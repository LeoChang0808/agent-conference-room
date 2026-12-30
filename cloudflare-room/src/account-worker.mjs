import { createGoogleOidcProvider } from "./account-google-oidc.mjs";

// Standalone Account runtime, currently enabled only by the local fixture.
const ENVIRONMENT = "test";
const FIXTURE_ORIGIN = "https://account-test.invalid";
const COOKIE = "__Host-office-account-test";
const LOGIN_COOKIE = "__Host-office-google-test";
const LOGIN_MS = 300_000;
const CALLBACK = "/auth/google/callback";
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

async function logout(db, auth, request) {
  const csrf = request.headers.get("X-Account-CSRF") ?? "";
  if (request.headers.get("Origin") !== FIXTURE_ORIGIN || !OPAQUE.test(csrf)) {
    return reply(403, { error: "forbidden" });
  }
  const result = await db.prepare(REVOKE)
    .bind(auth[2], ...auth, await digest(csrf)).first();
  if (result === null) {
    const active = await db.prepare(ACTIVE_SESSION).bind(...auth).first();
    return active ? reply(403, { error: "forbidden" }) : reply(401, { error: "unauthenticated" });
  }
  return reply(204, null, {
    "Set-Cookie": COOKIE + "=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax",
  });
}

const random = () => encode(crypto.getRandomValues(new Uint8Array(32)));
const encode = bytes => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

function cookie(name, value, seconds, httpOnly = true) {
  return name + "=" + value + "; Path=/; Max-Age=" + seconds + "; Secure" +
    (httpOnly ? "; HttpOnly" : "") + "; SameSite=Lax";
}

async function loginStart(request, db, provider) {
  const browser = sessionToken(request, LOGIN_COOKIE);
  if (request.method === "GET") {
    const csrf = browser ?? random();
    return reply(200, { csrf }, { "Set-Cookie": cookie(LOGIN_COOKIE, csrf, LOGIN_MS / 1000) });
  }
  if (request.method !== "POST") return reply(405, { error: "method_not_allowed" }, { Allow: "GET, POST" });
  if (!browser || request.headers.get("Origin") !== FIXTURE_ORIGIN ||
      request.headers.get("X-Account-CSRF") !== browser) return reply(403, { error: "forbidden" });

  const at = Date.now();
  const state = random(), nonce = random(), verifier = random();
  const challenge = encode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const prior = sessionToken(request);
  const location = provider.authorizationUrl({ state, nonce, challenge });
  const inserted = await db.batch([
    db.prepare("DELETE FROM account_google_logins WHERE environment = ? AND expires_at <= ?").bind(ENVIRONMENT, at),
    db.prepare("INSERT INTO account_google_logins (environment, browser_hash, state_hash, nonce, verifier, prior_hash, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")
      .bind(ENVIRONMENT, await digest(browser), await digest(state), nonce, verifier, prior && await digest(prior), at + LOGIN_MS),
  ]);
  if (inserted[1].meta.changes !== 1) return reply(409, { error: "login_in_progress" });
  return reply(303, null, { Location: location });
}

async function issueLogin(db, login, identity) {
  const at = Date.now();
  const accountId = crypto.randomUUID();
  const token = random(), csrf = random();
  const tokenHash = await digest(token);
  // A prior session revoked by another completed transaction cannot be reused
  // to create a second session. Account, identity and session share one batch.
  const eligible = `NOT EXISTS (
    SELECT 1 FROM account_sessions WHERE environment = ? AND token_hash = ? AND revoked_at IS NOT NULL
  )`;
  const existing = "SELECT account_id FROM account_identities WHERE environment = ? AND provider = 'google' AND issuer = ? AND subject = ?";
  const subject = [ENVIRONMENT, identity.issuer, identity.sub];
  const gate = [ENVIRONMENT, login.prior_hash];
  const results = await db.batch([
    db.prepare(`INSERT INTO accounts (environment, account_id)
      SELECT ?, ? WHERE ${eligible} AND NOT EXISTS (${existing})`)
      .bind(ENVIRONMENT, accountId, ...gate, ...subject),
    db.prepare(`INSERT INTO account_identities (environment, provider, issuer, subject, account_id)
      SELECT ?, 'google', ?, ?, account_id FROM accounts WHERE environment = ? AND account_id = ?`)
      .bind(...subject, ENVIRONMENT, accountId),
    db.prepare(`INSERT INTO account_sessions (environment, token_hash, account_id, csrf_hash, expires_at, idle_expires_at)
      SELECT ?, ?, a.account_id, ?, ?, ? FROM accounts AS a
      WHERE a.environment = ? AND a.revoked_at IS NULL AND a.account_id = (${existing}) AND ${eligible}`)
      .bind(ENVIRONMENT, tokenHash, await digest(csrf), at + 43_200_000, at + 1_800_000, ENVIRONMENT, ...subject, ...gate),
    db.prepare(`UPDATE account_sessions SET revoked_at = ?
      WHERE environment = ? AND token_hash = ? AND revoked_at IS NULL
        AND EXISTS (SELECT 1 FROM account_sessions WHERE environment = ? AND token_hash = ?)`)
      .bind(at, ...gate, ENVIRONMENT, tokenHash),
  ]);
  return results[2].meta.changes === 1 ? { token, csrf } : null;
}

async function loginCallback(request, url, db, provider) {
  const denied = () => reply(403, { error: "login_failed" });
  if (request.method !== "GET") return reply(405, { error: "method_not_allowed" }, { Allow: "GET" });
  const browser = sessionToken(request, LOGIN_COOKIE);
  const state = url.searchParams.get("state"), code = url.searchParams.get("code");
  if (!browser || !OPAQUE.test(state ?? "") || !code || url.searchParams.getAll("state").length !== 1 ||
      url.searchParams.getAll("code").length !== 1 || url.searchParams.has("error")) return denied();

  const browserHash = await digest(browser);
  const stateHash = await digest(state);
  const old = sessionToken(request);
  const login = await db.prepare(`UPDATE account_google_logins SET claimed = 1
    WHERE environment = ? AND browser_hash = ? AND state_hash = ? AND prior_hash IS ?
      AND expires_at > ? AND claimed = 0
    RETURNING nonce, verifier, expires_at, prior_hash`)
    .bind(ENVIRONMENT, browserHash, stateHash, old && await digest(old), Date.now()).first();
  if (!login) return denied();

  let issued;
  try {
    let identity;
    try {
      identity = await provider.exchangeAndVerify({ code, verifier: login.verifier, nonce: login.nonce });
    } catch {
      return denied();
    }
    if (Date.now() >= login.expires_at) return denied();
    issued = await issueLogin(db, login, identity);
  } finally {
    // Release only the transaction this callback claimed. A cleanup fault must
    // not hide a committed session. Expired rows are also pruned on start.
    await db.prepare("DELETE FROM account_google_logins WHERE environment = ? AND browser_hash = ? AND state_hash = ?")
      .bind(ENVIRONMENT, browserHash, stateHash).run().catch(() => {});
  }
  if (!issued) return denied();
  const response = reply(303, null, { Location: "/api/workspace" });
  response.headers.append("Set-Cookie", cookie(COOKIE, issued.token, 43_200));
  response.headers.append("Set-Cookie", cookie(LOGIN_COOKIE, "", 0));
  // Expose logout CSRF through a same-origin-only cookie, separate from the session.
  response.headers.append("Set-Cookie", cookie("__Host-office-csrf-test", issued.csrf, 43_200, false));
  return response;
}

export function createAccountWorker({ transport } = {}) {
  return { async fetch(request, env) {
    const url = new URL(request.url);
    if (env.ACCOUNT_ENABLED !== "1" || env.ACCOUNT_LOCAL_FIXTURE !== "synthetic" ||
        env.ACCOUNT_ENVIRONMENT !== ENVIRONMENT || url.origin !== FIXTURE_ORIGIN) {
      return reply(404, { error: "not_found" });
    }

    if (url.pathname === "/auth/google/start" || url.pathname === CALLBACK) {
      if (!env.ACCOUNT_GOOGLE_CLIENT_ID || !env.ACCOUNT_GOOGLE_CLIENT_SECRET) return reply(404, { error: "not_found" });
      try {
        const provider = createGoogleOidcProvider({
          clientId: env.ACCOUNT_GOOGLE_CLIENT_ID, clientSecret: env.ACCOUNT_GOOGLE_CLIENT_SECRET,
          redirectUri: FIXTURE_ORIGIN + CALLBACK, transport,
        });
        return await (url.pathname === CALLBACK ?
          loginCallback(request, url, env.ACCOUNT_DB, provider) : loginStart(request, env.ACCOUNT_DB, provider));
      } catch {
        return reply(503, { error: "unavailable" });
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
      return await (method === "GET" ? workspace(env.ACCOUNT_DB, auth, url) : logout(env.ACCOUNT_DB, auth, request));
    } catch {
      return reply(503, { error: "unavailable" });
    }
  } };
}

export default createAccountWorker();
