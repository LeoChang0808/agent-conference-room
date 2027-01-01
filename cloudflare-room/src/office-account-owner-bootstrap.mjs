// Owner-only local bootstrap for the real-seat Test owner board: one Account
// office and one owner, a short session claimed once from a local code, and
// revocation. No sign-in page, provider, identity, password or public route.
// Every step is an explicit operator call except the claim, which only the
// owner-controlled code (written once to an owner-only file by the host
// operator) can complete. Nothing is imported by a server or runtime until a
// caller mounts the claim handler with an explicit option.
//
//   migrateOwnerBootstrap   creates account_synthetic.account_session_claims
//                           (schema/office-account-owner-bootstrap-postgres.sql)
//   bootstrapOwner          one transaction: refuses if any Account office or
//                           account exists; adds one office, its workspace room
//                           and one owner. No identity row, session or grant.
//   issueOwnerClaim         a 5-minute, single-use code for a 1-8 hour session.
//                           Earlier unused codes are retired. Digest only.
//   consumeOwnerClaim       exact one use, under the same lock as issue and revoke,
//                           with the clock read after the lock: the winner creates
//                           the session (token and CSRF digests only) and gets the
//                           raw values once. A revoke never returns while a session
//                           it raced with stays live.
//   revokeOwnerSessions     revokes every session and unused code of the owner.
//   retireOwnerClaims       retires unused codes only (a claim file that failed to write).

import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { scopeId } from "./office-account-read.mjs";

const SCHEMA = new URL("../schema/office-account-owner-bootstrap-postgres.sql", import.meta.url);
const TABLE = "account_synthetic.account_session_claims";
const HOUR = 3_600_000;
export const CLAIM_MS = 300_000;
const CODE = /^[A-Za-z0-9_-]{43}$/;
const LOCK = "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('ai-office:owner-bootstrap'))";
const COLUMNS = "account_id:text:C:t,claim_hash:text::t,consumed_at:bigint::f,created_at:bigint::t,environment:text::t," +
  "expires_at:bigint::t,office_id:text:C:t,session_ms:bigint::t";
const CONSTRAINTS = [
  "account_session_claims_claim_hash_check c CHECK ((claim_hash ~ '^[0-9a-f]{64}$'::text))",
  "account_session_claims_environment_check c CHECK ((environment = 'test'::text))",
  "account_session_claims_environment_office_id_account_id_fkey f FOREIGN KEY (environment, office_id, account_id) " +
    "REFERENCES account_synthetic.account_memberships(environment, office_id, account_id)",
  "account_session_claims_pkey p PRIMARY KEY (environment, claim_hash)",
  "account_session_claims_session_ms_check c CHECK ((((session_ms >= 3600000) AND (session_ms <= 28800000)) AND ((session_ms % (3600000)::bigint) = 0)))",
  "account_session_claims_window c CHECK (((expires_at > created_at) AND (expires_at <= (created_at + 300000))))",
].sort().join("\n");

export class OwnerBootstrapError extends Error {
  constructor(code) { super(code); this.name = "OwnerBootstrapError"; this.code = code; }
}
const fail = code => { throw new OwnerBootstrapError(code); };
const digest = value => createHash("sha256").update(value).digest("hex");
const opaque = random => random(32).toString("base64url");

function validPool(pool) {
  if (typeof pool?.connect !== "function") throw new TypeError("A PostgreSQL pool is required");
}
function accountScope(value) {
  if (scopeId(value) === null || /^(?:office|room)-(?:test|syn)-/.test(value)) throw new TypeError("An Account office or room id is required");
  return value;
}
const validClock = now => { if (typeof now !== "function") throw new TypeError("A clock is required"); };

async function transaction(pool, work) {
  const client = await pool.connect();
  let broken = false;
  const lost = () => { broken = true; };
  client.on?.("error", lost);
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE");
    await client.query("SET LOCAL statement_timeout = '5s'");
    await client.query("SET LOCAL lock_timeout = '5s'");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { broken = true; }
    throw error;
  } finally {
    if (!broken) client.off?.("error", lost);
    client.release(broken);
  }
}

async function shape(client) {
  const { rows: [row] } = await client.query(`SELECT
    (SELECT string_agg(a.attname || ':' || pg_catalog.format_type(a.atttypid, NULL) || ':' || coalesce(c.collname, '') || ':' ||
        CASE WHEN a.attnotnull THEN 't' ELSE 'f' END, ',' ORDER BY a.attname)
      FROM pg_catalog.pg_attribute a LEFT JOIN pg_catalog.pg_collation c ON c.oid = a.attcollation AND a.attcollation <>
        (SELECT t.typcollation FROM pg_catalog.pg_type t WHERE t.oid = a.atttypid)
      WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped) AS columns,
    (SELECT string_agg(conname::text || ' ' || contype::text || ' ' || pg_catalog.pg_get_constraintdef(oid), E'\\n' ORDER BY conname)
      FROM pg_catalog.pg_constraint WHERE conrelid = $1::regclass) AS constraints`, [TABLE]);
  return row.columns === COLUMNS && typeof row.constraints === "string" && row.constraints.split("\n").sort().join("\n") === CONSTRAINTS;
}

/** Creates the claims table once, or confirms its exact reviewed shape. { status: "created" | "present" }. */
export async function migrateOwnerBootstrap({ pool } = {}) {
  validPool(pool);
  const statement = (await readFile(SCHEMA, "utf8")).replace(/^\s*--.*$/gm, "").trim();
  return transaction(pool, async client => {
    await client.query(LOCK);
    const { rows: [found] } = await client.query(`SELECT
      (pg_catalog.to_regclass('account_synthetic.account_memberships') IS NOT NULL)::text AS accounts,
      (pg_catalog.to_regclass('${TABLE}') IS NOT NULL)::text AS claims`);
    if (found.accounts !== "true") fail("E_PREREQUISITE");
    if (found.claims === "true") {
      if (!(await shape(client))) fail("E_UNEXPECTED_SHAPE");
      return { status: "present" };
    }
    await client.query(statement);
    if (!(await shape(client))) fail("E_UNEXPECTED_SHAPE");
    return { status: "created" };
  });
}

/**
 * The one owner of a fresh Account database. Refused (E_ALREADY_BOOTSTRAPPED)
 * once any Account office or account exists, so it can never add a second owner.
 */
export async function bootstrapOwner({ pool, environment, accountOfficeId, accountRoomId, accountId = "owner-local", title } = {}) {
  validPool(pool);
  if (environment !== "test" || typeof title !== "string" || title.length < 1 || title.length > 200 || !title.isWellFormed() ||
      /[\0-\x1f\x7f]/.test(title)) {
    throw new TypeError("The Test environment and a title of 1 to 200 characters are required");
  }
  for (const value of [accountOfficeId, accountRoomId, accountId]) accountScope(value);
  return transaction(pool, async client => {
    await client.query(LOCK);
    await client.query("LOCK TABLE account_synthetic.account_offices, account_synthetic.accounts IN SHARE ROW EXCLUSIVE MODE");
    const { rows: [state] } = await client.query(`SELECT
      (EXISTS (SELECT 1 FROM account_synthetic.account_offices) OR EXISTS (SELECT 1 FROM account_synthetic.accounts))::text AS taken`);
    if (state.taken !== "false") fail("E_ALREADY_BOOTSTRAPPED");
    for (const [sql, values] of [
      ["INSERT INTO account_synthetic.account_offices (environment, office_id) VALUES ($1, $2)", [environment, accountOfficeId]],
      [`INSERT INTO account_synthetic.account_room_projections (environment, office_id, room_id, title, status, revision, synthetic)
        VALUES ($1, $2, $3, $4, 'open', 1, 1)`, [environment, accountOfficeId, accountRoomId, title]],
      ["INSERT INTO account_synthetic.account_workspace_mappings (environment, office_id, room_id) VALUES ($1, $2, $3)",
        [environment, accountOfficeId, accountRoomId]],
      ["INSERT INTO account_synthetic.accounts (environment, account_id) VALUES ($1, $2)", [environment, accountId]],
      ["INSERT INTO account_synthetic.account_memberships (environment, office_id, account_id, role) VALUES ($1, $2, $3, 'owner')",
        [environment, accountOfficeId, accountId]],
    ]) await client.query(sql, values);
    return { status: "bootstrapped", accountOfficeId, accountId };
  });
}

// The office's one live owner: unrevoked membership and account. Anything else is refused.
// FOR SHARE holds the owner's rows until commit, so a concurrent revocation of
// the membership or account waits for this transaction and then takes effect.
const OWNER = `SELECT m.account_id FROM account_synthetic.account_memberships m
  JOIN account_synthetic.accounts a ON a.environment = m.environment AND a.account_id = m.account_id
  WHERE m.environment = $1 AND m.office_id = $2 AND m.role = 'owner' AND m.revoked_at IS NULL AND a.revoked_at IS NULL
  FOR SHARE OF m, a`;

/** A single-use code, valid 5 minutes, for one session of `hours` (1 to 8). Returns { code, expiresAt, hours }. */
export async function issueOwnerClaim({ pool, environment, accountOfficeId, hours, now, random = randomBytes } = {}) {
  validPool(pool);
  validClock(now);
  if (environment !== "test" || !Number.isSafeInteger(hours) || hours < 1 || hours > 8 || typeof random !== "function") {
    throw new TypeError("The Test environment and 1 to 8 hours are required");
  }
  accountScope(accountOfficeId);
  return transaction(pool, async client => {
    await client.query(LOCK);
    const { rows: owners } = await client.query(OWNER, [environment, accountOfficeId]);
    if (owners.length !== 1) fail("E_NO_OWNER");
    const at = now();
    // Only the newest code can be claimed.
    await client.query(`UPDATE ${TABLE} SET consumed_at = $3 WHERE environment = $1 AND office_id = $2 AND consumed_at IS NULL`,
      [environment, accountOfficeId, at]);
    const code = opaque(random);
    await client.query(`INSERT INTO ${TABLE} (environment, claim_hash, office_id, account_id, session_ms, created_at, expires_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7)`, [environment, digest(code), accountOfficeId, owners[0].account_id, hours * HOUR, at, at + CLAIM_MS]);
    return { code, expiresAt: at + CLAIM_MS, hours };
  });
}

/**
 * Consumes a code exactly once for this office. The one winner creates the
 * session and gets { status: "claimed", token, csrf, maxAgeSeconds } once;
 * every other outcome (unknown, used, expired, another office, no live owner)
 * is { status: "unknown" }. Only digests are stored.
 */
export async function consumeOwnerClaim({ pool, environment, accountOfficeId, code, now, random = randomBytes } = {}) {
  validPool(pool);
  validClock(now);
  if (environment !== "test") throw new TypeError("The Test environment is required");
  accountScope(accountOfficeId);
  if (typeof code !== "string" || !CODE.test(code)) return { status: "unknown" };
  return transaction(pool, async client => {
    // The same lock as issue and revoke, taken before the clock is read: a revoke
    // either finishes before this starts or waits for this session and revokes it,
    // and a code that expired while waiting is refused.
    await client.query(LOCK);
    const at = now();
    // The row lock makes the first committed UPDATE the only winner.
    const { rows: claims } = await client.query(`UPDATE ${TABLE} SET consumed_at = $4
      WHERE environment = $1 AND claim_hash = $2 AND office_id = $3 AND consumed_at IS NULL AND expires_at > $4
      RETURNING account_id, session_ms::text AS session_ms`, [environment, digest(code), accountOfficeId, at]);
    if (claims.length !== 1) return { status: "unknown" };
    const { rows: owners } = await client.query(OWNER, [environment, accountOfficeId]);
    if (owners.length !== 1 || owners[0].account_id !== claims[0].account_id) return { status: "unknown" };
    const sessionMs = Number(claims[0].session_ms);
    const token = opaque(random), csrf = opaque(random);
    await client.query(`INSERT INTO account_synthetic.account_sessions
      (environment, token_hash, account_id, csrf_hash, expires_at, idle_expires_at) VALUES ($1, $2, $3, $4, $5, $5)`,
    [environment, digest(token), claims[0].account_id, digest(csrf), at + sessionMs]);
    return { status: "claimed", token, csrf, maxAgeSeconds: sessionMs / 1000 };
  });
}

/** Revokes every live session and unused code of the office's owner(s). Returns { sessions, claims }. */
export async function revokeOwnerSessions({ pool, environment, accountOfficeId, now } = {}) {
  validPool(pool);
  validClock(now);
  if (environment !== "test") throw new TypeError("The Test environment is required");
  accountScope(accountOfficeId);
  return transaction(pool, async client => {
    await client.query(LOCK);
    const at = now();
    const sessions = await client.query(`UPDATE account_synthetic.account_sessions s SET revoked_at = $3
      WHERE s.environment = $1 AND s.revoked_at IS NULL AND s.account_id IN (SELECT account_id FROM account_synthetic.account_memberships
        WHERE environment = $1 AND office_id = $2 AND role = 'owner') RETURNING 1`, [environment, accountOfficeId, at]);
    const claims = await client.query(`UPDATE ${TABLE} SET consumed_at = $3
      WHERE environment = $1 AND office_id = $2 AND consumed_at IS NULL RETURNING 1`, [environment, accountOfficeId, at]);
    return { sessions: sessions.rows.length, claims: claims.rows.length };
  });
}

/** Retires every unused code of the office without touching sessions (a failed claim file write). Returns { claims }. */
export async function retireOwnerClaims({ pool, environment, accountOfficeId, now } = {}) {
  validPool(pool);
  validClock(now);
  accountScope(accountOfficeId);
  return transaction(pool, async client => {
    await client.query(LOCK);
    const claims = await client.query(`UPDATE ${TABLE} SET consumed_at = $3
      WHERE environment = $1 AND office_id = $2 AND consumed_at IS NULL RETURNING 1`, [environment, accountOfficeId, now()]);
    return { claims: claims.rows.length };
  });
}
