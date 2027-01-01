// Owner-only local bootstrap for the real-seat Test owner board: one Account
// office and one owner, a short session claimed once from a local code, and
// revocation. No sign-in page, provider, identity, password or public route.
// Every step is an explicit operator call except the claim, which only the
// owner-controlled code (written once to an owner-only file by the host
// operator) can complete. Nothing is imported by a server or runtime until a
// caller mounts the claim handler with an explicit option.
//
//   migrateOwnerBootstrap   creates account_synthetic.account_session_claims
//                           (schema/office-account-owner-bootstrap-postgres.sql) and the
//                           SECURITY DEFINER function account_synthetic.consume_owner_claim,
//                           EXECUTE revoked from PUBLIC; checks both exactly on later runs
//   bootstrapOwner          one transaction: refuses if any Account office or
//                           account exists; adds one office, its workspace room
//                           and one owner. No identity row, session or grant.
//   issueOwnerClaim         a 5-minute, single-use code for a 1-8 hour session, timed
//                           by the database clock. Earlier unused codes are retired.
//                           Digest only.
//   consumeOwnerClaim       calls the function, which the least-privilege account role
//                           may EXECUTE without any right on the claim, session, account
//                           or membership tables. Inside it: the owner lock, then the
//                           database clock, exact one use, the live owner held FOR SHARE,
//                           and the session from the caller's digests. No caller time.
//                           A revoke never returns while a session it raced with is live.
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
// The database's own clock in ms, read where it is used (after the lock), never a caller's.
const DB_NOW = "(pg_catalog.floor(pg_catalog.date_part('epoch', pg_catalog.clock_timestamp()) * 1000))::bigint";
export const CONSUME_FUNCTION = "account_synthetic.consume_owner_claim";
const CONSUME_SIGNATURE = `${CONSUME_FUNCTION}(p_environment text, p_office_id text, p_claim_hash text, p_token_hash text, p_csrf_hash text)`;
// The only way the least-privilege account role can claim: SECURITY DEFINER, owned by the
// migrating (operator) role, search_path pinned, EXECUTE revoked from PUBLIC. It takes the
// owner lock first, then reads the database clock itself, consumes exactly one unused,
// unexpired code of this office, checks the office's one live owner (rows held FOR SHARE)
// and inserts the session from the caller's digests. It returns the session length in ms,
// or NULL for every refusal. A caller cannot choose the time, the account or the lifetime.
const CONSUME_BODY = `
DECLARE
  v_now bigint;
  v_account text;
  v_ms bigint;
  v_owners integer;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('ai-office:owner-bootstrap'));
  v_now := ${DB_NOW};
  IF p_environment IS DISTINCT FROM 'test' OR p_office_id IS NULL OR p_claim_hash IS NULL OR p_token_hash IS NULL OR p_csrf_hash IS NULL
     OR p_claim_hash !~ '^[0-9a-f]{64}$' OR p_token_hash !~ '^[0-9a-f]{64}$' OR p_csrf_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;
  UPDATE account_synthetic.account_session_claims SET consumed_at = v_now
    WHERE environment = p_environment AND claim_hash = p_claim_hash AND office_id = p_office_id
      AND consumed_at IS NULL AND expires_at > v_now
    RETURNING account_id, session_ms INTO v_account, v_ms;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  PERFORM 1 FROM account_synthetic.account_memberships m
    JOIN account_synthetic.accounts a ON a.environment = m.environment AND a.account_id = m.account_id
    WHERE m.environment = p_environment AND m.office_id = p_office_id AND m.role = 'owner'
      AND m.revoked_at IS NULL AND a.revoked_at IS NULL AND m.account_id = v_account
    FOR SHARE OF m, a;
  GET DIAGNOSTICS v_owners = ROW_COUNT;
  IF v_owners <> 1 OR (SELECT count(*) FROM account_synthetic.account_memberships
      WHERE environment = p_environment AND office_id = p_office_id AND role = 'owner' AND revoked_at IS NULL) <> 1 THEN
    RETURN NULL;
  END IF;
  INSERT INTO account_synthetic.account_sessions (environment, token_hash, account_id, csrf_hash, expires_at, idle_expires_at)
    VALUES (p_environment, p_token_hash, v_account, p_csrf_hash, v_now + v_ms, v_now + v_ms);
  RETURN v_ms;
END
`;
const CONSUME_DDL = `CREATE FUNCTION ${CONSUME_SIGNATURE} RETURNS bigint LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp AS $consume$${CONSUME_BODY}$consume$`;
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

/**
 * The consume function exactly as reviewed: one function of that name, this body, SECURITY
 * DEFINER, pinned search_path, owned by the claims table's owner, returning bigint, and no
 * EXECUTE for PUBLIC. Grants to named roles are left to the role migration.
 */
async function functionShape(client) {
  const { rows } = await client.query(`SELECT p.prosrc, p.prosecdef::text AS definer, p.provolatile::text AS volatile,
      pg_catalog.array_to_string(p.proconfig, '|') AS config, pg_catalog.format_type(p.prorettype, NULL) AS returns,
      pg_catalog.pg_get_function_identity_arguments(p.oid) AS args, l.lanname,
      (p.proowner = c.relowner)::text AS same_owner,
      pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE')::text AS public_execute
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_catalog.pg_language l ON l.oid = p.prolang
    CROSS JOIN (SELECT relowner FROM pg_catalog.pg_class WHERE oid = '${TABLE}'::regclass) c
    WHERE n.nspname = 'account_synthetic' AND p.proname = 'consume_owner_claim'`);
  if (rows.length === 0) return "absent";
  const [row] = rows;
  return rows.length === 1 && row.prosrc === CONSUME_BODY && row.definer === "true" && row.volatile === "v" &&
    row.config === "search_path=pg_catalog, pg_temp" && row.returns === "bigint" && row.lanname === "plpgsql" &&
    row.args === "p_environment text, p_office_id text, p_claim_hash text, p_token_hash text, p_csrf_hash text" &&
    row.same_owner === "true" && row.public_execute === "false" ? "current" : "unexpected";
}
/**
 * Check only, no side effects: the state of account_synthetic.consume_owner_claim on the
 * caller's client, against the reviewed shape (exact signature and body, SECURITY DEFINER,
 * search_path exactly "pg_catalog, pg_temp", owned by the claims table's owner, returning
 * bigint, plpgsql, no PUBLIC EXECUTE, no other function of that name in the schema).
 * Returns "current", "absent" (no such function, or no claims table) or "unexpected".
 * It only reads the catalog; it takes no lock and runs no statement that changes anything.
 */
export async function consumeFunctionState(client) {
  if (typeof client?.query !== "function") throw new TypeError("A PostgreSQL client is required");
  const { rows: [found] } = await client.query(`SELECT (pg_catalog.to_regclass('${TABLE}') IS NOT NULL)::text AS claims`);
  if (found?.claims !== "true") return "absent";
  return functionShape(client);
}

/** The same check in its own READ ONLY transaction on a pool connection. Returns { state }. */
export async function checkConsumeFunction({ pool } = {}) {
  validPool(pool);
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY");
    await client.query("SET LOCAL statement_timeout = '5s'");
    const state = await consumeFunctionState(client);
    await client.query("ROLLBACK");
    return { state };
  } catch (error) {
    broken = true;
    throw error;
  } finally {
    client.release(broken);
  }
}

async function ensureFunction(client) {
  const state = await functionShape(client);
  if (state === "unexpected") fail("E_UNEXPECTED_SHAPE");
  if (state === "present" || state === "current") return "present";
  await client.query(CONSUME_DDL);
  await client.query(`REVOKE ALL ON FUNCTION ${CONSUME_FUNCTION}(text, text, text, text, text) FROM PUBLIC`);
  if (await functionShape(client) !== "current") fail("E_UNEXPECTED_SHAPE");
  return "created";
}

/**
 * Creates the claims table and the consume function once, or confirms their exact reviewed shape.
 * { status: "created" | "present" | "upgraded" } ("upgraded": the table was there, the function was added).
 */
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
      return { status: await ensureFunction(client) === "created" ? "upgraded" : "present" };
    }
    await client.query(statement);
    if (!(await shape(client))) fail("E_UNEXPECTED_SHAPE");
    await ensureFunction(client);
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
export async function issueOwnerClaim({ pool, environment, accountOfficeId, hours, random = randomBytes } = {}) {
  validPool(pool);
  if (environment !== "test" || !Number.isSafeInteger(hours) || hours < 1 || hours > 8 || typeof random !== "function") {
    throw new TypeError("The Test environment and 1 to 8 hours are required");
  }
  accountScope(accountOfficeId);
  return transaction(pool, async client => {
    await client.query(LOCK);
    const { rows: owners } = await client.query(OWNER, [environment, accountOfficeId]);
    if (owners.length !== 1) fail("E_NO_OWNER");
    // Only the newest code can be claimed. Codes are timed by the database clock, as consume is.
    await client.query(`UPDATE ${TABLE} SET consumed_at = ${DB_NOW} WHERE environment = $1 AND office_id = $2 AND consumed_at IS NULL`,
      [environment, accountOfficeId]);
    const code = opaque(random);
    const { rows: [row] } = await client.query(`INSERT INTO ${TABLE}
      (environment, claim_hash, office_id, account_id, session_ms, created_at, expires_at)
      SELECT $1, $2, $3, $4, $5, t.now, t.now + ${CLAIM_MS} FROM (SELECT ${DB_NOW} AS now) t RETURNING expires_at::text AS expires_at`,
    [environment, digest(code), accountOfficeId, owners[0].account_id, hours * HOUR]);
    return { code, expiresAt: Number(row.expires_at), hours };
  });
}

/**
 * Consumes a code exactly once for this office. The one winner creates the
 * session and gets { status: "claimed", token, csrf, maxAgeSeconds } once;
 * every other outcome (unknown, used, expired, another office, no live owner)
 * is { status: "unknown" }. Only digests are stored.
 */
export async function consumeOwnerClaim({ pool, environment, accountOfficeId, code, random = randomBytes } = {}) {
  validPool(pool);
  if (environment !== "test") throw new TypeError("The Test environment is required");
  accountScope(accountOfficeId);
  if (typeof code !== "string" || !CODE.test(code)) return { status: "unknown" };
  const token = opaque(random), csrf = opaque(random);
  // Everything that decides happens inside the function, under the owner lock and the database clock.
  const sessionMs = await transaction(pool, async client => {
    const { rows } = await client.query(`SELECT ${CONSUME_FUNCTION}($1, $2, $3, $4, $5)::text AS session_ms`,
      [environment, accountOfficeId, digest(code), digest(token), digest(csrf)]);
    return rows.length === 1 && rows[0].session_ms !== null ? Number(rows[0].session_ms) : null;
  });
  if (!Number.isSafeInteger(sessionMs) || sessionMs < HOUR || sessionMs > 8 * HOUR || sessionMs % HOUR !== 0) return { status: "unknown" };
  return { status: "claimed", token, csrf, maxAgeSeconds: sessionMs / 1000 };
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
