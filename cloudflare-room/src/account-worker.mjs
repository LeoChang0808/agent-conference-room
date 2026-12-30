// Standalone Account runtime, currently enabled only by the local fixture.
const ENVIRONMENT = "test";
const FIXTURE_ORIGIN = "https://account-test.invalid";
const COOKIE = "__Host-office-account-test";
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
  const options = { status, headers: { "Cache-Control": "no-store", ...headers } };
  return body === null ? new Response(null, options) : Response.json(body, options);
}

function sessionToken(request) {
  const matches = (request.headers.get("Cookie") ?? "").split(";").map(part => part.trim())
    .filter(part => part.startsWith(COOKIE + "="));
  const token = matches.length === 1 ? matches[0].slice(COOKIE.length + 1) : "";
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (env.ACCOUNT_ENABLED !== "1" || env.ACCOUNT_LOCAL_FIXTURE !== "synthetic" ||
        env.ACCOUNT_ENVIRONMENT !== ENVIRONMENT || url.origin !== FIXTURE_ORIGIN) {
      return reply(404, { error: "not_found" });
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
  },
};
