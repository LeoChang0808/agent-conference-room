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
import { TASK_REQUEST_LIMITS, taskRequestInput } from "./office-account-task-request.mjs";
import { summarizeOwnerSeatActivity } from "./office-account-task-board.mjs";
import { checkOwnerMeetingStatus } from "./office-meeting-status.mjs";
import { readFileSync } from "node:fs";

const COOKIE = "__Host-office-account-test";
const CSRF_COOKIE = "__Host-office-csrf-test";
const OPAQUE = /^[A-Za-z0-9_-]{43}$/;
const WORKSPACE = "/api/workspace";
const TEST_SEAT_BOARD = "/test-seat/board";
const LOCAL_CLAIM = "/auth/local-claim";
const LOGOUT = "/auth/logout";
// The owner's task-request intake (office-account-task-request.mjs), only with its service.
const TASK_REQUESTS = "/api/task-requests";
// N7 (B3): one request's meeting status, and the page's three meeting scripts, only with the meeting reader.
const MEETING_STATUS = /^\/api\/task-requests\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/meeting$/;
const MEETING_ASSETS = new Map([
  ["/account/meeting-status.js", () => readFileSync(new URL("./office-meeting-status.mjs", import.meta.url), "utf8")],
  ["/account/meeting-view.js", () => readFileSync(new URL("./office-meeting-view.mjs", import.meta.url), "utf8")
    .replace(`from "${"./office-meeting-status.mjs"}";`, `from "${"./meeting-status.js"}";`)],
  // Built as text: these are the browser's import paths, not this module's dependencies.
  ["/account/meeting-panel.js", () => `import { presentMeeting, renderMeeting } from "${"./meeting-view.js"}";\n` +
    "globalThis.officeMeetingView = Object.freeze({ presentMeeting, renderMeeting });\n"],
]);
const ASSETS = new Map([["/account", "document"], ["/account/style.css", "style"], ["/account/app.js", "script"]]);
const DOT_PNG = "/avatars/dot.png";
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

// The synthetic Email OTP login, only when an Email login service and the fake
// mailbox are injected. It shares the signed browser cookie with Google above.
const EMAIL_START = "/auth/email/start";
const EMAIL_SEND = "/auth/email/send";
const EMAIL_MAILBOX = "/auth/email/synthetic-mailbox";
const EMAIL_VERIFY = "/auth/email/verify";
const EMAIL_PAGE = "/auth/email/test-login";
const EMAIL_SCRIPT = "/auth/email/test-login.js";
const EMAIL_ROUTES = new Set([EMAIL_START, EMAIL_SEND, EMAIL_MAILBOX, EMAIL_VERIFY, EMAIL_PAGE, EMAIL_SCRIPT]);
const EMAIL_LOGIN_PAGE = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><title>合成 Test Email 登入</title>
<script src="${EMAIL_SCRIPT}" defer></script></head><body>
<h1>合成 Test Email 登入</h1><p>本機 Test · 只接受伺服器設定的合成 .invalid 地址。不會寄出任何真實 Email。</p>
<p><label>合成地址 <input id="email" type="email" autocomplete="off"></label>
<button id="send" type="button">寄送驗證碼（合成）</button></p>
<section aria-label="合成 Test 信箱"><h2>合成 Test 信箱（假的，非真實 Email）</h2>
<p>驗證碼只顯示給剛才要求它的同一個瀏覽器，一次，且很快失效。</p>
<button id="mailbox" type="button">開啟合成 Test 信箱</button><p id="message"></p></section>
<p><label>驗證碼 <input id="code" inputmode="numeric" autocomplete="off" maxlength="8"></label>
<button id="verify" type="button">登入</button></p><p id="status" role="status"></p></body></html>`;
const EMAIL_LOGIN_SCRIPT = `const $ = id => document.getElementById(id);
let csrf = null;
const post = (path, body) => fetch(path, { method: "POST", headers: { Accept: "application/json",
  "Content-Type": "application/json", "X-Account-CSRF": csrf }, body: JSON.stringify(body ?? {}) });
$("send").addEventListener("click", async () => {
  $("status").textContent = "";
  try {
    const boot = await fetch("${EMAIL_START}", { headers: { Accept: "application/json" } });
    if (!boot.ok) throw Error();
    csrf = (await boot.json()).csrf;
    const sent = await post("${EMAIL_SEND}", { email: $("email").value });
    if (!sent.ok) throw Error();
    $("status").textContent = "若地址可用，驗證碼已放入合成 Test 信箱。";
  } catch { $("status").textContent = "無法寄送，請稍後再試。"; }
});
$("mailbox").addEventListener("click", async () => {
  $("message").textContent = "";
  try {
    const box = await post("${EMAIL_MAILBOX}");
    if (!box.ok) throw Error();
    const held = await box.json();
    $("message").textContent = held.available ? "合成驗證碼：" + held.code : "合成 Test 信箱是空的。";
  } catch { $("message").textContent = "合成 Test 信箱是空的。"; }
});
$("verify").addEventListener("click", async () => {
  $("status").textContent = "";
  try {
    const done = await post("${EMAIL_VERIFY}", { email: $("email").value, code: $("code").value });
    if (!done.ok) throw Error();
    location.assign("${SIGNED_IN}");
  } catch { $("status").textContent = "登入未完成，請重新開始。"; }
});
`;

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
  googleLogin, syntheticProvider, loginOrigin, emailLogin, syntheticMailbox, ownerSnapshot, listenPort = 0, dotPng,
  testSeatBoard, ownerClaim, taskRequests, taskRequestDecisions, meetingStatus } = {}) {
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
  // The synthetic Email login is mounted only with its service and the fake mailbox.
  const emailOn = on && emailLogin !== undefined;
  if (emailOn && (["bootstrap", "send", "finish"].some(name => typeof emailLogin?.[name] !== "function") ||
      typeof syntheticMailbox?.run !== "function" || typeof syntheticMailbox.take !== "function")) {
    throw new TypeError("The synthetic Email login needs a login service and its synthetic mailbox");
  }
  const officeOn = on && uiPreview === true && officeShell === true;
  const snapshotOn = officeOn && ownerSnapshot !== undefined;
  if (snapshotOn && (typeof ownerSnapshot?.read !== "function" || ownerSnapshot.scope?.environment !== "test" ||
      ownerSnapshot.scope.officeId !== scope?.officeId || ownerSnapshot.scope.roomId !== scope?.roomId)) {
    throw new TypeError("An owner snapshot reader for the fixed test scope is required");
  }
  // A mounted portrait is shown only to the owner the snapshot reader accepts.
  if (officeOn && dotPng !== undefined && !snapshotOn) {
    throw new TypeError("A mounted portrait needs the owner snapshot reader");
  }
  // The real-seat Test owner board (office-account-test-seat-board.mjs): one JSON route, only with its reader,
  // and only for owners of this server's own Account office.
  const testSeatOn = on && testSeatBoard !== undefined;
  if (testSeatOn && (typeof testSeatBoard?.read !== "function" || testSeatBoard.scope?.environment !== "test" ||
      testSeatBoard.scope.accountOfficeId !== scope?.officeId)) {
    throw new TypeError("A real-seat Test board reader for this server's Account office is required");
  }
  // Real-seat data is never reachable through a synthetic sign-in, and never mixed
  // with the synthetic meeting snapshot or its portrait on the same page.
  if (testSeatOn && (loginOn || emailOn || snapshotOn || dotPng !== undefined)) {
    throw new TypeError("The real-seat Test board runs without synthetic sign-in, the synthetic snapshot or a portrait");
  }
  // The owner-only local claim (office-account-owner-bootstrap.mjs): one POST route that turns
  // an owner-held one-time code into a session, only beside the real-seat board.
  const claimOn = on && ownerClaim !== undefined;
  if (claimOn && (!testSeatOn || typeof ownerClaim?.consume !== "function" || ownerClaim.scope?.environment !== "test" ||
      ownerClaim.scope.accountOfficeId !== scope?.officeId)) {
    throw new TypeError("The local claim needs the real-seat board and a claim service for this server's Account office");
  }
  // The owner's task requests: two JSON routes on one service, only beside the real-seat board, for the
  // same Account office and, when the board names it, the same real-seat room.
  const taskRequestsOn = on && taskRequests !== undefined;
  if (taskRequestsOn && (!testSeatOn || typeof taskRequests?.submit !== "function" || typeof taskRequests.list !== "function" ||
      taskRequests.scope?.environment !== "test" || taskRequests.scope.accountOfficeId !== scope?.officeId ||
      (testSeatBoard.scope?.officeId !== undefined && (taskRequests.scope.officeId !== testSeatBoard.scope.officeId ||
        taskRequests.scope.roomId !== testSeatBoard.scope.roomId)))) {
    throw new TypeError("Task requests need the real-seat board and a service for this server's Account office and room");
  }
  // N3: Dot's decisions shown on the owner's own requests, only beside the task-request routes, for the same scope.
  const decisionsOn = taskRequestsOn && taskRequestDecisions !== undefined;
  if (taskRequestDecisions !== undefined && (!taskRequestsOn || typeof taskRequestDecisions?.read !== "function" ||
      ["environment", "accountOfficeId", "officeId", "roomId"].some(key => taskRequestDecisions.scope?.[key] !== taskRequests.scope[key]))) {
    throw new TypeError("Task-request decisions need the task-request routes and a reader for the same scope");
  }
  // N7 (B2, B3), default off: one request's meeting status, read-only, beside Dot's decisions, for the same scope.
  // The reader is asked about one request only after this owner's own list (N1's reviewed function, with its session,
  // owner, office and room checks) has shown that request. It gets the request ID and the session digest (B5: its
  // own database function checks the owner again in the same call), never a cookie or bearer; it must be this
  // service's own database source, never another service. What it returns is shown, never used to decide anything
  // here (authorityStatus is a label, not a permission).
  const meetingStatusOn = decisionsOn && meetingStatus !== undefined;
  if (meetingStatus !== undefined && (!decisionsOn || typeof meetingStatus?.read !== "function" ||
      ["environment", "accountOfficeId", "officeId", "roomId"].some(key => meetingStatus.scope?.[key] !== taskRequests.scope[key]))) {
    throw new TypeError("Meeting status needs the task-request decisions and a reader for the same scope");
  }
  // The Office page reads the board instead of the synthetic snapshot only in this mode.
  const testSeatPage = officeOn && testSeatOn;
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

  // Office static routes. The optional Dot portrait (trusted server bytes from a
  // local runtime mount, absent by default) adds exactly one fixed image route.
  let origin, starting, closing, officeAssets, officeCsp, officeRoutes = OFFICE_ASSETS;

  async function handle(req, res) {
    const headers = req.headersDistinct;
    const address = server.address();
    if (!address || headers.host?.length !== 1 || headers.host[0] !== `127.0.0.1:${address.port}` ||
        (headers.origin && (headers.origin.length !== 1 || headers.origin[0] !== origin))) {
      return refuse(res, 403, "forbidden");
    }
    if (claimOn && req.url === LOCAL_CLAIM) {
      if (req.method !== "POST") return refuse(res, 405, "method_not_allowed", { Allow: "POST" });
      // A same-origin fetch only: this exact Origin, Fetch Metadata if any, and a custom
      // header no form or navigation can send. The code is never in the URL or a log.
      const marker = headers["x-account-claim"];
      if (!headers.origin || !intended(headers) || marker?.length !== 1 || marker[0] !== "1") return refuse(res, 403, "forbidden");
      const body = await jsonFields(req, ["code"]);
      if (!body) return refuse(res, 400, "invalid_request");
      if (active >= maxActive) return reply(res, 503, { available: false });
      let result;
      try {
        result = await withinDeadline(requestTimeoutMs, async signal => {
          active++;
          try {
            const claimed = await ownerClaim.consume(body.code);
            return signal.aborted ? null : claimed;
          } finally { active--; }
        });
      } catch {
        // The outcome may be unknown; nothing is set.
        return reply(res, 503, { available: false });
      }
      if (result === null) return reply(res, 503, { available: false });
      if (result?.status !== "claimed" || !OPAQUE.test(result.token ?? "") || !OPAQUE.test(result.csrf ?? "") ||
          !Number.isSafeInteger(result.maxAgeSeconds) || result.maxAgeSeconds < 3600 || result.maxAgeSeconds > 28800) {
        return reply(res, 401, { available: false });
      }
      return reply(res, 204, null, { "Set-Cookie": [setCookie(COOKIE, result.token, result.maxAgeSeconds),
        setCookie(CSRF_COOKIE, result.csrf, result.maxAgeSeconds, false)] });
    }
    if (taskRequestsOn && req.url === TASK_REQUESTS) return handleTaskRequests(req, res, headers);
    if (meetingStatusOn && MEETING_STATUS.test(req.url)) return handleMeetingStatus(req, res, headers, MEETING_STATUS.exec(req.url)[1]);
    if (testSeatOn && req.url === TEST_SEAT_BOARD) {
      if (req.method !== "GET") return refuse(res, 405, "method_not_allowed", { Allow: "GET" });
      if (!intended(headers)) return refuse(res, 403, "forbidden");
      if (req.headers["transfer-encoding"] !== undefined || Number(req.headers["content-length"] ?? 0) !== 0) {
        return refuse(res, 400, "invalid_request");
      }
      const token = sessionToken(headers.cookie);
      if (!token) return reply(res, 401, { available: false });
      if (active >= maxActive) return reply(res, 503, { available: false });
      try {
        const result = await withinDeadline(requestTimeoutMs, async signal => {
          active++;
          try {
            const read = await testSeatBoard.read(digest(token));
            return signal.aborted ? null : read;
          } finally { active--; }
        });
        // Missing sessions, other roles, other offices or rooms and storage trouble all read the same.
        if (result?.available !== true || result.board?.namespace !== "test-seat") return reply(res, 401, { available: false });
        const { environment, namespace, tasks, events, truncated } = result.board;
        const checkedAt = Date.now();
        return reply(res, 200, { available: true, board: { environment, namespace, tasks, events,
          seatActivity: summarizeOwnerSeatActivity({ tasks, events }, checkedAt, result.seatStatus),
          truncated: { tasks: truncated?.tasks === true, events: truncated?.events === true } },
          checkedAt: new Date(checkedAt).toISOString() });
      } catch {
        return reply(res, 503, { available: false });
      }
    }
    const officeAsset = officeOn && officeRoutes.get(req.url);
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
      // The optional local portrait: the same owner check as /snapshot (live
      // session, owner role, unrevoked, mapped room), the same opaque 401 for
      // anonymous, pending, viewer, revoked, foreign or signed-out callers.
      if (req.url === DOT_PNG) {
        const token = sessionToken(headers.cookie);
        if (!token) return reply(res, 401, { available: false }, headersOut);
        if (active >= maxActive) return reply(res, 503, { available: false }, headersOut);
        let allowed;
        try {
          allowed = await withinDeadline(requestTimeoutMs, async signal => {
            active++;
            try {
              const snapshot = await ownerSnapshot.read(digest(token));
              return !signal.aborted && snapshot?.available === true;
            } finally { active--; }
          });
        } catch {
          return reply(res, 503, { available: false }, headersOut);
        }
        if (allowed !== true) return reply(res, 401, { available: false }, headersOut);
        const [type, body] = officeAssets.get(DOT_PNG);
        res.writeHead(200, {
          ...headersOut, "Content-Type": type, "Content-Length": body.byteLength,
          "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
          "Cross-Origin-Resource-Policy": "same-origin", Vary: "Cookie", Connection: "close",
        });
        return res.end(body);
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
          // The optional synthetic task board passes through only its named parts.
          const board = result.board?.available === true && Array.isArray(result.board.tasks) && Array.isArray(result.board.events)
            ? { available: true, synthetic: true, tasks: result.board.tasks, events: result.board.events,
              truncated: { tasks: result.board.truncated?.tasks === true, events: result.board.truncated?.events === true } }
            : result.board?.available === false ? { available: false } : undefined;
          return reply(res, 200, { available: true, meeting: result.meeting, task: null, quota: [], ...(board ? { board } : {}),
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
    if (emailOn && EMAIL_ROUTES.has(req.url)) return handleEmail(req, res, headers);
    const meetingAsset = on && uiPreview === true && meetingStatusOn && MEETING_ASSETS.get(req.url);
    if (meetingAsset) {
      if (req.method !== "GET") return refuse(res, 405, "method_not_allowed", { Allow: "GET" });
      if (!intendedAsset(headers, "script")) return refuse(res, 403, "forbidden");
      if (!noBody(req)) return refuse(res, 400, "invalid_request");
      const body = meetingAsset();
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Content-Length": Buffer.byteLength(body), "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin",
        "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'", Connection: "close" });
      return res.end(body);
    }
    const asset = on && uiPreview === true && ASSETS.get(req.url);
    if (asset) {
      if (req.method !== "GET") return refuse(res, 405, "method_not_allowed", { Allow: "GET" });
      if (!intendedAsset(headers, asset)) return refuse(res, 403, "forbidden");
      if (req.headers["transfer-encoding"] !== undefined || Number(req.headers["content-length"] ?? 0) !== 0) {
        return refuse(res, 400, "invalid_request");
      }
      const response = accountUi(req.url, true, { localPreview: true, syntheticLogin: loginOn, syntheticEmailLogin: emailOn,
        officeLink: snapshotOn || testSeatPage, testSeat: testSeatOn, localClaim: claimOn,
        ...(taskRequestsOn ? { taskRequests: true } : {}), ...(meetingStatusOn ? { meetingStatus: true } : {}) });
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
          // Re-use the live signed common bootstrap this browser already holds, so
          // switching between login methods keeps one browser digest.
          issued = await bounded(() => googleLogin.bootstrap({ reuse: browser }));
        } catch {
          return refuse(res, 503, "unavailable");
        }
        if (!issued) return refuse(res, 503, "unavailable");
        // A reused value keeps its cookie as set: no new Set-Cookie, no longer lifetime.
        return reply(res, 200, { csrf: issued.browser },
          issued.reused === true ? {} : { "Set-Cookie": setCookie(LOGIN_COOKIE, issued.browser, LOGIN_MS / 1000) });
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

  /** A small JSON object with exactly the named string fields, or null. */
  async function jsonFields(req, names) {
    const type = req.headers["content-type"];
    const length = Number(req.headers["content-length"]);
    if (type !== "application/json" || req.headers["transfer-encoding"] !== undefined ||
        !Number.isSafeInteger(length) || length < 2 || length > 512) return null;
    let text = "";
    for await (const chunk of req) {
      text += chunk;
      if (text.length > 512) return null;
    }
    let value;
    try { value = JSON.parse(text); } catch { return null; }
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    const keys = Object.keys(value);
    if (keys.length !== names.length || names.some(name => typeof value[name] !== "string" || value[name].length > 254)) return null;
    return value;
  }

  /** The task-request body: application/json, exactly Content-Length bytes, at most 8192, one JSON object; or null. */
  async function taskRequestBody(req) {
    const length = req.headers["content-length"];
    if (req.headers["content-type"] !== "application/json" || req.headers["transfer-encoding"] !== undefined ||
        typeof length !== "string" || !/^[1-9][0-9]{0,4}$/.test(length) || Number(length) > TASK_REQUEST_LIMITS.bodyBytes) return null;
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > TASK_REQUEST_LIMITS.bodyBytes) return null;
      chunks.push(chunk);
    }
    let text;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)); } catch { return null; }
    try { return taskRequestInput(JSON.parse(text)); } catch { return null; }
  }

  async function handleTaskRequests(req, res, headers) {
    if (req.method !== "GET" && req.method !== "POST") return refuse(res, 405, "method_not_allowed", { Allow: "GET, POST" });
    // A same-origin fetch() only, as for the board and logout; a write also needs this exact Origin and the CSRF header.
    if (!intended(headers)) return refuse(res, 403, "forbidden");
    const write = req.method === "POST";
    let proof;
    if (write) {
      const csrf = headers["x-account-csrf"];
      if (!headers.origin || csrf?.length !== 1 || !OPAQUE.test(csrf[0])) return refuse(res, 403, "forbidden");
      proof = digest(csrf[0]);
    } else if (req.headers["transfer-encoding"] !== undefined || Number(req.headers["content-length"] ?? 0) !== 0) {
      return refuse(res, 400, "invalid_request");
    }
    const token = sessionToken(headers.cookie);
    if (!token) return write ? refuse(res, 401, "unauthenticated") : reply(res, 401, { available: false });
    const input = write ? await taskRequestBody(req) : null;
    if (write && !input) return refuse(res, 400, "invalid_request");
    if (active >= maxActive) return write ? refuse(res, 503, "unavailable") : reply(res, 503, { available: false });
    let result;
    try {
      result = await withinDeadline(requestTimeoutMs, async signal => {
        active++;
        try {
          const tokenHash = digest(token);
          const done = write ? await taskRequests.submit({ tokenHash, csrfHash: proof, ...input }) : await taskRequests.list({ tokenHash });
          // N3: the same owner's decisions, read with the same session digest; any refusal reads as unknown.
          if (!write && decisionsOn && done?.available === true) {
            const read = await taskRequestDecisions.read({ tokenHash });
            if (read?.available !== true || !(read.decisions instanceof Map)) return signal.aborted ? null : { available: false };
            done.requests = done.requests.map(request => {
              const decision = read.decisions.get(request.requestId);
              return { ...request, status: decision ? decision.status : request.status,
                decision: decision ? { decidedAt: decision.decidedAt, taskIds: [...decision.taskIds] } : null };
            });
          }
          return signal.aborted ? null : done;
        } finally { active--; }
      });
    } catch {
      // The outcome of a write may be unknown: the client retries with the same requestKey.
      return write ? refuse(res, 503, "unavailable") : reply(res, 503, { available: false });
    }
    if (!write) {
      if (result?.available !== true || !Array.isArray(result.requests)) return reply(res, result === null ? 503 : 401, { available: false });
      return reply(res, 200, { available: true, requests: result.requests, truncated: result.truncated === true,
        checkedAt: new Date().toISOString() });
    }
    if (result === null) return refuse(res, 503, "unavailable");
    if (result.status === "created" || result.status === "replayed") {
      const { requestId, status, createdAt } = result.request;
      return reply(res, result.status === "created" ? 201 : 200, { requestId, status, createdAt, replayed: result.status === "replayed" });
    }
    if (result.status === "conflict") return refuse(res, 409, "conflict");
    if (result.status === "limit") return refuse(res, 429, "limit");
    if (result.status === "invalid") return refuse(res, 400, "invalid_request");
    if (result.status === "unauthenticated") return refuse(res, 401, "unauthenticated");
    return refuse(res, 503, "unavailable");
  }

  /**
   * GET one request's meeting status for the signed-in owner: { available: true, meeting: status | null, checkedAt }.
   * The owner's own list decides first whether the request is theirs (a request another owner made, one outside the
   * list's newest 20, a missing or ended session: all the same opaque answer); then the reader gets the request ID and the
   * session digest, for its own owner check in this service's database (B5), never a cookie or bearer.
   */
  async function handleMeetingStatus(req, res, headers, requestId) {
    if (req.method !== "GET") return refuse(res, 405, "method_not_allowed", { Allow: "GET" });
    if (!intended(headers)) return refuse(res, 403, "forbidden");
    if (!noBody(req)) return refuse(res, 400, "invalid_request");
    const token = sessionToken(headers.cookie);
    if (!token) return reply(res, 401, { available: false });
    if (active >= maxActive) return reply(res, 503, { available: false });
    let result;
    try {
      result = await withinDeadline(requestTimeoutMs, async signal => {
        active++;
        try {
          const tokenHash = digest(token);
          const mine = await taskRequests.list({ tokenHash });
          if (mine?.available !== true || !Array.isArray(mine.requests)) return { status: 401 };
          if (!mine.requests.some(request => request?.requestId === requestId)) return { status: 404 };
          // The session digest goes to this service's own database source, which checks the owner again (B5).
          const found = await meetingStatus.read({ tokenHash, requestId });
          if (signal.aborted) return null;
          // Exactly this request's status in the owner shape, or null for no thread; anything else reads as unknown.
          if (found?.available !== true || !Object.hasOwn(found, "meeting") ||
              (found.meeting !== null && checkOwnerMeetingStatus(found.meeting)?.requestId !== requestId)) return null;
          return { status: 200, meeting: found.meeting === null ? null : structuredClone(found.meeting) };
        } finally { active--; }
      });
    } catch {
      return reply(res, 503, { available: false });
    }
    if (result === null || result === undefined) return reply(res, 503, { available: false });
    if (result.status !== 200) return reply(res, result.status, { available: false });
    return reply(res, 200, { available: true, meeting: result.meeting, checkedAt: new Date().toISOString() });
  }

  async function handleEmail(req, res, headers) {
    const url = req.url;
    if (url === EMAIL_PAGE || url === EMAIL_SCRIPT) {
      if (req.method !== "GET") return refuse(res, 405, "method_not_allowed", { Allow: "GET" });
      if (!intendedAsset(headers, url === EMAIL_SCRIPT ? "script" : "document")) return refuse(res, 403, "forbidden");
      if (!noBody(req)) return refuse(res, 400, "invalid_request");
      return url === EMAIL_PAGE ? page(res, "text/html", EMAIL_LOGIN_PAGE) : page(res, "text/javascript", EMAIL_LOGIN_SCRIPT);
    }
    if (url === EMAIL_START) {
      if (req.method !== "GET") return refuse(res, 405, "method_not_allowed", { Allow: "GET" });
      if (!intended(headers)) return refuse(res, 403, "forbidden");
      if (!noBody(req)) return refuse(res, 400, "invalid_request");
      // The same signed browser cookie as the Google login; nothing is stored.
      let issued;
      try {
        issued = await bounded(() => emailLogin.bootstrap({ reuse: cookieValue(headers.cookie, LOGIN_COOKIE) }));
      } catch {
        return refuse(res, 503, "unavailable");
      }
      if (!issued) return refuse(res, 503, "unavailable");
      // A reused value keeps its cookie as set: no new Set-Cookie, no longer lifetime.
      return reply(res, 200, { csrf: issued.browser },
        issued.reused === true ? {} : { "Set-Cookie": setCookie(LOGIN_COOKIE, issued.browser, LOGIN_MS / 1000) });
    }
    if (req.method !== "POST") return refuse(res, 405, "method_not_allowed", { Allow: "POST" });
    const browser = cookieValue(headers.cookie, LOGIN_COOKIE);
    const csrf = headers["x-account-csrf"];
    // Before any body, service or storage: same-origin fetch, this exact Origin, and
    // the signed value back both as cookie and as header.
    if (!intended(headers) || !headers.origin || !browser || csrf?.length !== 1 || csrf[0] !== browser) {
      return refuse(res, 403, "forbidden");
    }
    const priorToken = sessionToken(headers.cookie);
    const who = { browserHash: digest(browser), priorHash: priorToken && digest(priorToken) };

    if (url === EMAIL_MAILBOX) {
      if (!noBody(req) && !(req.headers["content-type"] === "application/json" && Number(req.headers["content-length"]) <= 2)) {
        return refuse(res, 400, "invalid_request");
      }
      for await (const chunk of req) void chunk;
      // The cookie/header echo alone is insufficient: revalidate the signed,
      // unexpired bootstrap before exposing the one-use synthetic code.
      let issued;
      try {
        issued = await bounded(() => emailLogin.bootstrap({ reuse: browser }));
      } catch {
        return refuse(res, 503, "unavailable");
      }
      if (!issued) return refuse(res, 503, "unavailable");
      if (issued.reused !== true || issued.browser !== browser) {
        return reply(res, 200, { available: false, synthetic: true });
      }
      // Process memory only; the code is shown here once and never put in a URL.
      const held = syntheticMailbox.take(who);
      return reply(res, 200, held ? { available: true, synthetic: true, email: held.email, code: held.code }
        : { available: false, synthetic: true });
    }
    if (url === EMAIL_SEND) {
      const body = await jsonFields(req, ["email"]);
      if (!body) return refuse(res, 400, "invalid_request");
      let result;
      try {
        result = await bounded(() => syntheticMailbox.run(who, () =>
          emailLogin.send({ browser, csrf: csrf[0], priorToken, email: body.email })));
      } catch {
        return refuse(res, 503, "unavailable");
      }
      if (result === null) return refuse(res, 503, "unavailable");
      // The same answer whether or not the address may sign in.
      return reply(res, 202, { status: "accepted" });
    }
    // Verify.
    const body = await jsonFields(req, ["email", "code"]);
    if (!body) return refuse(res, 400, "invalid_request");
    let result;
    try {
      result = await bounded(() => emailLogin.finish({ browser, csrf: csrf[0], priorToken, email: body.email, code: body.code }));
    } catch {
      // The outcome may be unknown, so no cookie is set or cleared.
      return refuse(res, 503, "unavailable");
    }
    if (result === null) return refuse(res, 503, "unavailable");
    if (result.status !== "signed_in") return refuse(res, 401, "signin_failed");
    return reply(res, 200, { location: SIGNED_IN }, { "Set-Cookie": [setCookie(COOKIE, result.token, SESSION_SECONDS),
      setCookie(CSRF_COOKIE, result.csrf, SESSION_SECONDS, false), setCookie(LOGIN_COOKIE, "", 0)] });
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
          const { loadPortableOfficeAssets, OFFICE_PREVIEW_CSP, dotAvatar } = await import("./portable-office-preview.mjs");
          const dot = dotAvatar(dotPng);
          officeAssets = await loadPortableOfficeAssets({ sceneSvg, dot, accountLink: true, accountSnapshot: snapshotOn || testSeatPage,
            boardSource: testSeatPage ? "test-seat" : undefined });
          if (dot) officeRoutes = new Map([...OFFICE_ASSETS, [DOT_PNG, "image"]]);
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
