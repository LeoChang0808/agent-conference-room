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

/** The one session token of the one Cookie header, or null. */
function sessionToken(values) {
  if (values?.length !== 1) return null;
  const matches = values[0].split(";").map(part => part.trim()).filter(part => part.startsWith(COOKIE + "="));
  const token = matches.length === 1 ? matches[0].slice(COOKIE.length + 1) : "";
  return OPAQUE.test(token) ? token : null;
}

/**
 * `scope` is the one synthetic office and room this server serves. `reader`,
 * `refresher` and `logouter` are the account read, refresh and logout services.
 * start() binds 127.0.0.1 on an ephemeral port and returns its origin.
 */
export function createPortableAccountServer({ enabled = false, scope, reader, refresher, logouter,
  uiPreview = false, officeShell = false, sceneSvg, requestTimeoutMs = 4000, maxActive = 16, maxConnections = 64 } = {}) {
  const on = enabled === true;
  const officeOn = on && uiPreview === true && officeShell === true;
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
      // No account-bound Office data authority is installed by this shell.
      if (officeSnapshot) return reply(res, 401, { available: false }, headersOut);
      const [type, body] = officeAssets.get(req.url);
      res.writeHead(200, {
        ...headersOut, "Content-Type": type, "Content-Length": Buffer.byteLength(body),
        "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff", Connection: "close",
      });
      return res.end(body);
    }
    const asset = on && uiPreview === true && ASSETS.get(req.url);
    if (asset) {
      if (req.method !== "GET") return refuse(res, 405, "method_not_allowed", { Allow: "GET" });
      if (!intendedAsset(headers, asset)) return refuse(res, 403, "forbidden");
      if (req.headers["transfer-encoding"] !== undefined || Number(req.headers["content-length"] ?? 0) !== 0) {
        return refuse(res, 400, "invalid_request");
      }
      const response = accountUi(req.url, true, { localPreview: true });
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
          officeAssets = await loadPortableOfficeAssets({ sceneSvg, accountLink: true });
          officeCsp = OFFICE_PREVIEW_CSP;
        }
        const listening = once(server, "listening");
        server.listen(0, "127.0.0.1");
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
