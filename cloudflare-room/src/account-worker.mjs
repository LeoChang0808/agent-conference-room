import { resolveAccountTestProfile } from "./account-test-profile.mjs";
import { accountUi } from "./account-ui.mjs";
import { createEmailLink } from "./account-email-link.mjs";
import { beginAccountLink, completeAccountLink, beginGoogleLinkAuth, claimGoogleLinkAuth, storeVerifiedLinkProof, accountLinkStatus, cancelAccountLink, LINK_MS } from "./account-link.mjs";
import { canonicalEmail, createEmailOtp } from "./account-email-otp.mjs";
import { createGoogleOidcProvider, isGoogleAuthorizationCode } from "./account-google-oidc.mjs";
import { LOGIN_MS, ensureLoginGeneration, isLiveBootstrap, issueBootstrap, loginLimit, openLoginState, readBootstrap } from "./account-login-admission.mjs";

// Standalone Account runtime, currently enabled only by the local fixture.
const ENVIRONMENT = "test";
const FIXTURE_ORIGIN = "https://account-test.invalid";
const COOKIE = "__Host-office-account-test";
const LOGIN_COOKIE = "__Host-office-google-test";
const CALLBACK = "/auth/google/callback";
const LOGIN_ERROR = "/auth/google/error";
const CSRF_COOKIE = "__Host-office-csrf-test";
const loginFailed = () => reply(303, null, { Location: LOGIN_ERROR });
const OPAQUE = /^[A-Za-z0-9_-]{43}$/;

const ACTIVE_SESSION = `
  SELECT s.environment, s.account_id, s.token_hash
  FROM account_sessions AS s
  JOIN accounts AS a
    ON a.environment = s.environment AND a.account_id = s.account_id
  WHERE s.environment = ? AND s.token_hash = ?
    AND s.revoked_at IS NULL AND a.revoked_at IS NULL
    AND s.expires_at > ? AND s.idle_expires_at > ?
`;

const WORKSPACE = `
  WITH active AS (${ACTIVE_SESSION}),
  approved AS (
    SELECT m.environment, m.account_id, p.office_id, p.room_id, p.title, p.status, p.revision
    FROM account_memberships AS m
    JOIN account_workspace_mappings AS w
      ON w.environment = m.environment AND w.office_id = m.office_id
    JOIN account_room_projections AS p
      ON p.environment = w.environment AND p.office_id = w.office_id AND p.room_id = w.room_id
    WHERE m.revoked_at IS NULL AND p.synthetic = 1
      AND (? IS NULL OR p.office_id = ?) AND (? IS NULL OR p.room_id = ?)
  )
  SELECT p.office_id, p.room_id, p.title, p.status, p.revision
  FROM active AS a
  LEFT JOIN approved AS p ON p.environment = a.environment AND p.account_id = a.account_id
  ORDER BY p.office_id, p.room_id
  LIMIT 1
`;

const REVOKE = `
  UPDATE account_sessions
  SET revoked_at = ?
  WHERE (environment, token_hash) IN (
    SELECT environment, token_hash FROM (${ACTIVE_SESSION})
  ) AND csrf_hash = ?
  RETURNING 1 AS revoked
`;

function reply(status, body, headers = {}) {
  const options = { status, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", ...headers } };
  return body === null ? new Response(null, options) : Response.json(body, options);
}

function sessionToken(request, name = COOKIE) {
  const matches = (request.headers.get("Cookie") ?? "").split(";").map(part => part.trim())
    .filter(part => part.startsWith(name + "="));
  const token = matches.length === 1 ? matches[0].slice(name.length + 1) : "";
  return OPAQUE.test(token) ? token : null;
}

async function digest(value) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

async function workspace(db, auth, url) {
  const { searchParams: query } = url;
  const office = query.get("officeId");
  const room = query.get("roomId");
  const row = await db.prepare(WORKSPACE).bind(...auth, office, office, room, room).first();
  if (row === null) return reply(401, { error: "unauthenticated" });
  if (!row.room_id || query.getAll("officeId").length > 1 || query.getAll("roomId").length > 1) {
    return reply(403, { error: "forbidden" });
  }
  return reply(200, {
    synthetic: true, officeId: row.office_id, roomId: row.room_id,
    title: row.title, status: row.status, revision: row.revision,
  });
}

async function logout(db, auth, request, origin) {
  const csrf = request.headers.get("X-Account-CSRF") ?? "";
  if (request.headers.get("Origin") !== origin || !OPAQUE.test(csrf)) {
    return reply(403, { error: "forbidden" });
  }
  const result = await db.prepare(REVOKE)
    .bind(auth[2], ...auth, await digest(csrf)).first();
  if (result === null) {
    const active = await db.prepare(ACTIVE_SESSION).bind(...auth).first();
    return active ? reply(403, { error: "forbidden" }) : reply(401, { error: "unauthenticated" });
  }
  const response = reply(204, null);
  response.headers.append("Set-Cookie", cookie(COOKIE, "", 0));
  response.headers.append("Set-Cookie", cookie(CSRF_COOKIE, "", 0, false));
  return response;
}

const random = () => encode(crypto.getRandomValues(new Uint8Array(32)));
const encode = bytes => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

function cookie(name, value, seconds, httpOnly = true) {
  return name + "=" + value + "; Path=/; Max-Age=" + seconds + "; Secure" +
    (httpOnly ? "; HttpOnly" : "") + "; SameSite=Lax";
}

// Signing needs no new configuration; the label separates this use from OAuth.
const bootstrapKey = env => env.ACCOUNT_GOOGLE_CLIENT_SECRET || env.ACCOUNT_EMAIL_FIXTURE_KEY;

/** An anonymous GET writes nothing. Only a signed, live cookie is looked up, read only. */
async function loginBrowser(request, env, origin) {
  const browser = sessionToken(request, LOGIN_COOKIE);
  const at = Date.now();
  if (request.method === "GET") {
    if (browser) {
      if (!isLiveBootstrap(await readBootstrap(bootstrapKey(env), origin, browser), at)) {
        return reply(409, { error: "stale_login" });
      }
      const spent = await env.ACCOUNT_DB.prepare(`SELECT browser_hash FROM account_google_logins
        WHERE environment = ? AND browser_hash = ? AND (expires_at <= ? OR session_hash IS NOT NULL)`)
        .bind(ENVIRONMENT, await digest(browser), at).first();
      return spent ? reply(409, { error: "stale_login" }) : reply(200, { csrf: browser });
    }
    const csrf = await issueBootstrap(bootstrapKey(env), origin, at);
    return reply(200, { csrf }, { "Set-Cookie": cookie(LOGIN_COOKIE, csrf, LOGIN_MS / 1000) });
  }
}

async function loginStart(request, env, provider, profile) {
  const { origin } = profile;
  if (request.method === "GET") return loginBrowser(request, env, origin);
  const browser = sessionToken(request, LOGIN_COOKIE);
  const at = Date.now();
  if (request.method !== "POST") return reply(405, { error: "method_not_allowed" }, { Allow: "GET, POST" });
  if (!browser || request.headers.get("Origin") !== origin ||
      request.headers.get("X-Account-CSRF") !== browser) return reply(403, { error: "forbidden" });
  if (!isLiveBootstrap(await readBootstrap(bootstrapKey(env), origin, browser), at)) {
    return reply(409, { error: "stale_login" });
  }
  const limit = loginLimit(env.ACCOUNT_LOGIN_ADMISSION_LIMIT, profile.fixture);
  if (limit === null) return reply(503, { error: "unavailable" });

  const state = random(), nonce = random(), verifier = random();
  const challenge = encode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const prior = sessionToken(request);
  const location = provider.authorizationUrl({ state, nonce, challenge });
  const opened = await openLoginState(env.ACCOUNT_DB, {
    environment: ENVIRONMENT, browser: await digest(browser), at, limit,
    state: await digest(state), nonce, verifier, prior: prior && await digest(prior),
  });
  if (opened === "busy") return reply(409, { error: "login_in_progress" });
  if (opened !== "opened") return reply(429, { error: "rate_limited" }, { "Retry-After": String(LOGIN_MS / 1000) });
  if (request.headers.get("Accept") === "application/json") return reply(200, { location });
  return reply(303, null, { Location: location });
}

async function issueLogin(db, login, identity) {
  const at = Date.now();
  const accountId = crypto.randomUUID();
  const token = random(), csrf = random();
  const tokenHash = await digest(token);
  // A prior session revoked by another completed transaction cannot be reused
  // to create a second session. Account, identity and session share one batch.
  const eligible = `EXISTS (
    SELECT 1 FROM account_google_logins WHERE environment = ? AND browser_hash = ? AND state_hash = ?
      AND expires_at > ? AND claimed = 1 AND session_hash IS NULL
  ) AND NOT EXISTS (
    SELECT 1 FROM account_sessions WHERE environment = ? AND token_hash = ? AND revoked_at IS NOT NULL
  )`;
  const existing = "SELECT account_id FROM account_identities WHERE environment = ? AND provider = ? AND issuer = ? AND subject = ?";
  const subject = [ENVIRONMENT, identity.provider ?? "google", identity.issuer, identity.sub];
  const prior = [ENVIRONMENT, login.prior_hash];
  const transaction = [ENVIRONMENT, login.browser_hash, login.state_hash];
  const gate = [...transaction, at, ...prior];
  const results = await db.batch([
    db.prepare(`INSERT INTO accounts (environment, account_id)
      SELECT ?, ? WHERE ${eligible} AND NOT EXISTS (${existing})`)
      .bind(ENVIRONMENT, accountId, ...gate, ...subject),
    db.prepare(`INSERT INTO account_identities (environment, provider, issuer, subject, account_id)
      SELECT ?, ?, ?, ?, account_id FROM accounts WHERE environment = ? AND account_id = ?`)
      .bind(...subject, ENVIRONMENT, accountId),
    db.prepare(`INSERT INTO account_sessions (environment, token_hash, account_id, csrf_hash, expires_at, idle_expires_at)
      SELECT ?, ?, a.account_id, ?, ?, ? FROM accounts AS a
      WHERE a.environment = ? AND a.revoked_at IS NULL AND a.account_id = (${existing}) AND ${eligible}`)
      .bind(ENVIRONMENT, tokenHash, await digest(csrf), at + 43_200_000, at + 1_800_000, ENVIRONMENT, ...subject, ...gate),
    db.prepare(`UPDATE account_sessions SET revoked_at = ?
      WHERE environment = ? AND token_hash = ? AND revoked_at IS NULL
        AND EXISTS (SELECT 1 FROM account_sessions WHERE environment = ? AND token_hash = ?)`)
      .bind(at, ...prior, ENVIRONMENT, tokenHash),
    db.prepare(`UPDATE account_google_logins SET session_hash = ?, nonce = NULL, verifier = NULL
      WHERE environment = ? AND browser_hash = ? AND state_hash = ?
        AND EXISTS (SELECT 1 FROM account_sessions WHERE environment = ? AND token_hash = ?)`)
      .bind(tokenHash, ...transaction, ENVIRONMENT, tokenHash),
  ]);
  return results[2].meta.changes === 1 ? { token, csrf } : null;
}

async function loginCallback(request, url, env, provider, origin) {
  const db = env.ACCOUNT_DB;
  if (request.method !== "GET") return reply(405, { error: "method_not_allowed" }, { Allow: "GET" });
  const html = wantsHtml(request);
  const fail = () => html ? reply(303, null, { Location: "/account?signin=failed" }) : loginFailed();
  const browser = sessionToken(request, LOGIN_COOKIE);
  const state = url.searchParams.get("state"), code = url.searchParams.get("code");
  if (!browser || !OPAQUE.test(state ?? "") || !isGoogleAuthorizationCode(code) || url.searchParams.getAll("state").length !== 1 ||
      url.searchParams.getAll("code").length !== 1 || url.searchParams.has("error")) return fail();
  // A cookie this server never signed reaches no storage. The row carries the deadline.
  if (await readBootstrap(bootstrapKey(env), origin, browser) === null) return fail();

  const browserHash = await digest(browser);
  const stateHash = await digest(state);
  const old = sessionToken(request);
  const login = await db.prepare(`UPDATE account_google_logins SET claimed = 1
    WHERE environment = ? AND browser_hash = ? AND state_hash = ? AND prior_hash IS ?
      AND expires_at > ? AND claimed = 0
    RETURNING browser_hash, state_hash, nonce, verifier, expires_at, prior_hash`)
    .bind(ENVIRONMENT, browserHash, stateHash, old && await digest(old), Date.now()).first();
  if (!login) return fail();

  let issued;
  try {
    let identity;
    try {
      identity = await provider.exchangeAndVerify({ code, verifier: login.verifier, nonce: login.nonce });
    } catch {
      return fail();
    }
    if (Date.now() >= login.expires_at) return fail();
    issued = await issueLogin(db, login, identity);
  } finally {
    // Failed verification permits a fresh state. Completed generations retain
    // their committed session hash until their original expiry.
    if (!issued) {
      await db.prepare(`UPDATE account_google_logins
        SET state_hash = NULL, nonce = NULL, verifier = NULL, prior_hash = NULL, claimed = 0
        WHERE environment = ? AND browser_hash = ? AND state_hash = ? AND session_hash IS NULL`)
        .bind(ENVIRONMENT, browserHash, stateHash).run().catch(() => {});
    }
  }
  if (!issued) return fail();
  return loggedIn(issued, html ? "/account" : "/api/workspace");
}

async function emailLogin(request, env, deliver, verify, profile) {
  if (typeof deliver !== "function" || !env.ACCOUNT_EMAIL_FIXTURE_KEY) return reply(404, { error: "not_found" });
  const db = env.ACCOUNT_DB;
  if (request.method === "GET" && !verify) return loginBrowser(request, env, profile.origin);
  if (request.method !== "POST") return reply(405, { error: "method_not_allowed" });
  const browser = sessionToken(request, LOGIN_COOKIE);
  if (!browser || request.headers.get("Origin") !== FIXTURE_ORIGIN ||
      request.headers.get("X-Account-CSRF") !== browser) return reply(403, { error: "forbidden" });
  const denied = () => reply(401, { error: "verification_failed" });
  const accepted = () => reply(202, { message: "If eligible, a code will be sent." });
  try {
    const form = await request.json();
    const email = canonicalEmail(form?.email);
    if (!email) return verify ? denied() : accepted();
    const otp = createEmailOtp({ deliver, secret: env.ACCOUNT_EMAIL_FIXTURE_KEY, environment: ENVIRONMENT });
    const old = sessionToken(request);
    const prior = old && await digest(old), browserHash = await digest(browser);
    if (!verify) {
      const at = Date.now();
      // An unsigned or expired generation gets the blind answer and writes nothing.
      if (!isLiveBootstrap(await readBootstrap(bootstrapKey(env), profile.origin, browser), at)) return accepted();
      const limit = loginLimit(env.ACCOUNT_LOGIN_ADMISSION_LIMIT, profile.fixture);
      if (limit === null || !await ensureLoginGeneration(db, { environment: ENVIRONMENT, browser: browserHash, at, limit })) {
        return reply(429, { error: "rate_limited" });
      }
      await otp.send(db, browserHash, prior, email);
      return accepted();
    }
    if (typeof form.code !== "string" || !/^[0-9]{8}$/.test(form.code)) return denied();
    const login = await otp.claim(db, browserHash, prior, email, form.code);
    if (!login) return denied();
    let issued;
    try {
      issued = await issueLogin(db, login, { provider: "email", issuer: "email", sub: email });
      return issued ? loggedIn(issued, "/api/workspace", request.headers.get("Accept") === "application/json") : denied();
    } finally {
      if (!issued) {
        await db.prepare(`UPDATE account_google_logins SET state_hash = NULL, prior_hash = NULL, claimed = 0
          WHERE environment = ? AND browser_hash = ? AND state_hash = ? AND session_hash IS NULL`)
          .bind(ENVIRONMENT, browserHash, login.state_hash).run().catch(() => {});
      }
    }
  } catch {
    return verify ? denied() : accepted();
  }
}

function wantsHtml(request) {
  return (request.headers.get("Accept") ?? "").split(",").some(value => value.trim() === "text/html");
}

function loggedIn(issued, location = "/api/workspace", json = false) {
  const response = json ? reply(200, { signedIn: true }) : reply(303, null, { Location: location });
  response.headers.append("Set-Cookie", cookie(COOKIE, issued.token, 43_200));
  response.headers.append("Set-Cookie", cookie(LOGIN_COOKIE, "", 0));
  // Expose logout CSRF through a same-origin-only cookie, separate from the session.
  response.headers.append("Set-Cookie", cookie(CSRF_COOKIE, issued.csrf, 43_200, false));
  return response;
}

const LINK_COOKIE = "__Host-office-link-test";
const LINK_HANDLE = "__Host-office-link-handle-test";
const linkHandle = request => request.headers.get("X-Account-Link") ?? sessionToken(request, LINK_HANDLE) ?? "";

async function linkStatus(request, env) {
  if (env.ACCOUNT_LINK_ENABLED !== "1") return reply(404, { error: "not_found" });
  if (request.method !== "GET") return reply(405, { error: "method_not_allowed" }, { Allow: "GET" });
  const session = sessionToken(request);
  if (!session) return reply(401, { error: "unauthenticated" });
  const browser = sessionToken(request, LINK_COOKIE), link = sessionToken(request, LINK_HANDLE);
  const status = await accountLinkStatus(env.ACCOUNT_DB, {
    environment: ENVIRONMENT, session: await digest(session), at: Date.now(),
    browser: browser && await digest(browser), link: link && await digest(link),
  });
  return status ? reply(200, status) : reply(401, { error: "unauthenticated" });
}

async function accountLink(request, env, action) {
  if (env.ACCOUNT_LINK_ENABLED !== "1") return reply(404, { error: "not_found" });
  if (request.method !== "POST") return reply(405, { error: "method_not_allowed" }, { Allow: "POST" });
  const token = sessionToken(request);
  if (!token) return reply(401, { error: "unauthenticated" });
  const csrf = request.headers.get("X-Account-CSRF") ?? "";
  const forbidden = () => reply(403, { error: "forbidden" });
  if (request.headers.get("Origin") !== FIXTURE_ORIGIN || !OPAQUE.test(csrf)) return forbidden();

  const binding = { environment: ENVIRONMENT, session: await digest(token), csrf: await digest(csrf) };
  const db = env.ACCOUNT_DB;
  if (action === "start") {
    const link = random(), browser = random();
    const ok = await beginAccountLink(db, {
      ...binding, browser: await digest(browser), link: await digest(link), at: Date.now(),
    });
    if (!ok) return forbidden();
    const response = reply(201, { link });
    response.headers.append("Set-Cookie", cookie(LINK_COOKIE, browser, LINK_MS / 1000));
    response.headers.append("Set-Cookie", cookie(LINK_HANDLE, link, LINK_MS / 1000));
    return response;
  }

  const link = linkHandle(request);
  const browser = sessionToken(request, LINK_COOKIE);
  if (!browser || !OPAQUE.test(link)) return forbidden();
  const linkBinding = { ...binding, browser: await digest(browser), link: await digest(link), at: Date.now() };
  if (action === "cancel") {
    if (!await cancelAccountLink(db, linkBinding)) return forbidden();
    const response = reply(204, null);
    response.headers.append("Set-Cookie", cookie(LINK_COOKIE, "", 0));
    response.headers.append("Set-Cookie", cookie(LINK_HANDLE, "", 0));
    return response;
  }
  const next = random(), nextCsrf = random();
  const result = await completeAccountLink(db, { ...linkBinding, next: await digest(next), nextCsrf: await digest(nextCsrf) });
  if (!result) return forbidden();
  const seconds = Math.max(0, Math.floor((result.expires_at - Date.now()) / 1000));
  const response = reply(204, null);
  response.headers.append("Set-Cookie", cookie(COOKIE, next, seconds));
  response.headers.append("Set-Cookie", cookie(CSRF_COOKIE, nextCsrf, seconds, false));
  response.headers.append("Set-Cookie", cookie(LINK_COOKIE, "", 0));
  response.headers.append("Set-Cookie", cookie(LINK_HANDLE, "", 0));
  return response;
}

const LINK_GOOGLE_START = "/auth/link/google/start";
const LINK_GOOGLE_CALLBACK = "/auth/link/google/callback";
const googleLinkFailed = request => wantsHtml(request) ? reply(303, null, { Location: "/account?link=failed" }) : loginFailed();
const LINK_GOOGLE_READY = "/auth/link/google/ready";

async function googleLink(request, url, env, transport) {
  if (env.ACCOUNT_LINK_ENABLED !== "1" || !env.ACCOUNT_GOOGLE_CLIENT_ID || !env.ACCOUNT_GOOGLE_CLIENT_SECRET) {
    return reply(404, { error: "not_found" });
  }
  const start = url.pathname === LINK_GOOGLE_START;
  const method = start ? "POST" : "GET";
  if (request.method !== method) return reply(405, { error: "method_not_allowed" }, { Allow: method });
  if (url.pathname === LINK_GOOGLE_READY) return reply(200, { step: "continue_link" });
  const session = sessionToken(request), browser = sessionToken(request, LINK_COOKIE);
  if (!session || !browser) return start ? reply(403, { error: "forbidden" }) : googleLinkFailed(request);
  const binding = {
    environment: ENVIRONMENT, session: await digest(session), browser: await digest(browser),
    clientId: env.ACCOUNT_GOOGLE_CLIENT_ID,
  };
  const provider = createGoogleOidcProvider({
    clientId: binding.clientId, clientSecret: env.ACCOUNT_GOOGLE_CLIENT_SECRET,
    redirectUri: FIXTURE_ORIGIN + LINK_GOOGLE_CALLBACK, promptAccountSelection: true, transport,
  });
  if (start) {
    const csrf = request.headers.get("X-Account-CSRF") ?? "";
    const link = linkHandle(request);
    const slot = request.headers.get("X-Account-Link-Slot");
    if (request.headers.get("Origin") !== FIXTURE_ORIGIN || !OPAQUE.test(csrf) ||
        !OPAQUE.test(link) || !["existing", "incoming"].includes(slot)) return reply(403, { error: "forbidden" });
    const state = random(), nonce = random(), verifier = random();
    const challenge = encode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
    const opened = await beginGoogleLinkAuth(env.ACCOUNT_DB, {
      ...binding, state: await digest(state), nonce, verifier, csrf: await digest(csrf),
      link: await digest(link), slot, at: Date.now(),
    });
    if (!opened) return reply(403, { error: "forbidden" });
    const location = provider.authorizationUrl({ state, nonce, challenge });
    return request.headers.get("Accept") === "application/json" ?
      reply(200, { location }) : reply(303, null, { Location: location });
  }

  const { searchParams: query } = url;
  const state = query.get("state"), code = query.get("code");
  if (!OPAQUE.test(state ?? "") || !isGoogleAuthorizationCode(code) || query.getAll("state").length !== 1 ||
      query.getAll("code").length !== 1 || query.has("error")) return googleLinkFailed(request);
  const claimed = await claimGoogleLinkAuth(env.ACCOUNT_DB, { ...binding, state: await digest(state), at: Date.now() });
  if (!claimed) return googleLinkFailed(request);
  const identity = await provider.exchangeAndVerify({ code, verifier: claimed.verifier, nonce: claimed.nonce });
  const stored = await storeVerifiedLinkProof(env.ACCOUNT_DB, {
    ...binding, link: claimed.link_hash, slot: claimed.slot, at: Date.now(),
    proof: { purpose: "link", provider: "google", issuer: identity.issuer, subject: identity.sub },
  });
  return stored ? reply(303, null, { Location: wantsHtml(request) ? "/account" : LINK_GOOGLE_READY }) : googleLinkFailed(request);
}

async function emailLink(request, env, deliver, verify) {
  if (env.ACCOUNT_LINK_ENABLED !== "1" || typeof deliver !== "function" || !env.ACCOUNT_EMAIL_FIXTURE_KEY) {
    return reply(404, { error: "not_found" });
  }
  if (request.method !== "POST") return reply(405, { error: "method_not_allowed" }, { Allow: "POST" });
  const session = sessionToken(request), browser = sessionToken(request, LINK_COOKIE);
  const csrf = request.headers.get("X-Account-CSRF") ?? "", link = linkHandle(request);
  const slot = request.headers.get("X-Account-Link-Slot");
  if (!session || !browser || request.headers.get("Origin") !== FIXTURE_ORIGIN ||
      !OPAQUE.test(csrf) || !OPAQUE.test(link) || !["existing", "incoming"].includes(slot)) {
    return reply(403, { error: "forbidden" });
  }
  const denied = () => reply(401, { error: "verification_failed" });
  // Mint an indistinguishable handle before processing even for rejected
  // addresses, rate limits, and delivery failures. Only stored handles verify.
  const challenge = verify ? null : crypto.randomUUID();
  const accepted = () => reply(202, { message: "If eligible, a code will be sent.", challenge });
  try {
    const form = await request.json();
    const email = canonicalEmail(form?.email);
    if (!email) return verify ? denied() : accepted();
    const binding = {
      environment: ENVIRONMENT, slot, email, session: await digest(session),
      browser: await digest(browser), csrf: await digest(csrf), link: await digest(link),
    };
    const flow = createEmailLink({ secret: env.ACCOUNT_EMAIL_FIXTURE_KEY, deliver });
    if (!verify) {
      await flow.send(env.ACCOUNT_DB, binding, challenge);
      return accepted();
    }
    if (typeof form.challenge !== "string" || !/^[0-9a-f-]{36}$/.test(form.challenge) ||
        typeof form.code !== "string" || !/^[0-9]{8}$/.test(form.code)) return denied();
    return await flow.verify(env.ACCOUNT_DB, binding, form.challenge, form.code) ?
      reply(200, { step: "continue_link" }) : denied();
  } catch {
    return verify ? denied() : accepted();
  }
}

function accountWorker(resolveProfile, { transport, deliverEmail } = {}) {
  return { async fetch(request, env) {
    const url = new URL(request.url);
    const profile = resolveProfile(env);
    if (!profile || url.origin !== profile.origin) {
      return reply(404, { error: "not_found" });
    }

    if (["/account", "/account/style.css", "/account/app.js"].includes(url.pathname)) {
      return request.method === "GET" ? accountUi(url.pathname, profile.fixture) :
        reply(405, { error: "method_not_allowed" }, { Allow: "GET" });
    }

    if (profile.fixture && (url.pathname === "/auth/link/email/start" || url.pathname === "/auth/link/email/verify")) {
      return await emailLink(request, env, deliverEmail, url.pathname.endsWith("/verify"));
    }

    if (profile.fixture && ([LINK_GOOGLE_START, LINK_GOOGLE_CALLBACK, LINK_GOOGLE_READY].includes(url.pathname))) {
      try {
        return await googleLink(request, url, env, transport);
      } catch {
        return url.pathname === LINK_GOOGLE_CALLBACK ? googleLinkFailed(request) : reply(503, { error: "unavailable" });
      }
    }

    if (profile.fixture && (["/auth/link/start", "/auth/link/complete", "/auth/link/cancel", "/auth/link/status"].includes(url.pathname))) {
      try {
        return await (url.pathname.endsWith("/status") ? linkStatus(request, env) :
          accountLink(request, env, url.pathname.split("/").at(-1)));
      } catch {
        return reply(503, { error: "unavailable" });
      }
    }

    if (profile.fixture && (url.pathname === "/auth/email/start" || url.pathname === "/auth/email/verify")) {
      try {
        return await emailLogin(request, env, deliverEmail, url.pathname.endsWith("/verify"), profile);
      } catch {
        return reply(503, { error: "unavailable" });
      }
    }

    if (url.pathname === LOGIN_ERROR) {
      return reply(403, { error: "login_failed" });
    }
    if (url.pathname === "/auth/google/start" || url.pathname === CALLBACK) {
      if (!env.ACCOUNT_GOOGLE_CLIENT_ID || !env.ACCOUNT_GOOGLE_CLIENT_SECRET) return reply(404, { error: "not_found" });
      try {
        const provider = createGoogleOidcProvider({
          clientId: env.ACCOUNT_GOOGLE_CLIENT_ID, clientSecret: env.ACCOUNT_GOOGLE_CLIENT_SECRET,
          redirectUri: profile.origin + CALLBACK, transport: profile.fixture ? transport : undefined,
        });
        return await (url.pathname === CALLBACK ?
          loginCallback(request, url, env, provider, profile.origin) : loginStart(request, env, provider, profile));
      } catch {
        return url.pathname === CALLBACK ?
          (wantsHtml(request) ? reply(303, null, { Location: "/account?signin=failed" }) : loginFailed()) :
          reply(503, { error: "unavailable" });
      }
    }

    const method = url.pathname === "/api/workspace" ? "GET" : url.pathname === "/auth/logout" ? "POST" : null;
    if (!method) return reply(404, { error: "not_found" });
    if (request.method !== method) return reply(405, { error: "method_not_allowed" }, { Allow: method });
    const token = sessionToken(request);
    if (!token) return reply(401, { error: "unauthenticated" });

    try {
      const hash = await digest(token);
      const at = Date.now();
      const auth = [ENVIRONMENT, hash, at, at];
      return await (method === "GET" ? workspace(env.ACCOUNT_DB, auth, url) : logout(env.ACCOUNT_DB, auth, request, profile.origin));
    } catch {
      return reply(503, { error: "unavailable" });
    }
  } };
}

export function createAccountWorker(options) {
  return accountWorker(env => env.ACCOUNT_ENABLED === "1" && env.ACCOUNT_LOCAL_FIXTURE === "synthetic" &&
    env.ACCOUNT_ENVIRONMENT === ENVIRONMENT ? { origin: FIXTURE_ORIGIN, fixture: true } : null, options);
}

export const accountTestWorker = accountWorker(resolveAccountTestProfile);
export default createAccountWorker();
