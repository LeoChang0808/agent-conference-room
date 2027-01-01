// Least-privilege database roles of the operational Test runtime. The bootstrap
// superuser `seat_test` stays with the operator only; the runtime core and the
// optional Account service each get their own login role:
//
//   seat_core     office_synthetic.room_anchors and room_records: read and write.
//                 Nothing in account_synthetic.
//   seat_account  account_synthetic reads the Account service makes; session
//                 refresh and revoke (UPDATE of idle_expires_at and revoked_at only);
//                 office_synthetic.room_records only through row-level security:
//                 rows of a room bound in account_test_seat_rooms whose record is
//                 task:<id>, event:<n> or seat-generation. No credential, grant,
//                 cursor, receipt or other authority record is visible.
//                 EXECUTE on the functions in ACCOUNT_FUNCTIONS that exist (package
//                 E's owner claim; N1's task-request submit and list), and nothing more.
//
// migrateRole runs as the superuser in one transaction under an advisory lock. It
// grants only what is listed, then checks what each role can EFFECTIVELY do —
// through its own grants, PUBLIC's and any membership — on every table, view,
// sequence, column, schema, function and database, plus grant options, ownership
// and the exact room_records policies. Anything broader than the list fails the
// whole migration (E_EFFECTIVE_PRIVILEGE, E_GRANT_OPTION, E_OWNERSHIP,
// E_POLICY_UNEXPECTED, E_ROLE_UNSAFE) and nothing changes: a broader grant made
// by someone else, to PUBLIC or to the role, is reported, never revoked here.
// The only PUBLIC defaults it removes are CONNECT/TEMPORARY on this cluster's
// databases and PUBLIC's rights on schema public, which hold no data.
// Passwords reach the server only as SCRAM-SHA-256 verifiers.
import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { DATABASE } from "./layout.mjs";
import { OWNER_MEETING_STATUS_ROLE_ENTRY } from "../../cloudflare-room/src/office-account-meeting-status-pg.mjs";

export const CORE_ROLE = "seat_core";
export const ACCOUNT_ROLE = "seat_account";
const LIMITS = { [CORE_ROLE]: 12, [ACCOUNT_ROLE]: 6 };
const coded = code => Object.assign(new Error(code), { code });

/**
 * The hook for package E: functions seat_account may EXECUTE once they exist.
 * Each is granted only when package E's own reviewed check, loaded from E's
 * module, reports it "current" (exact signature, exact body, SECURITY DEFINER,
 * search_path exactly pg_catalog, pg_temp, owner, no PUBLIC EXECUTE, no
 * overload), and this module's own checks agree. A function of that name with
 * no reviewed check available, or any other state, fails closed
 * (E_FUNCTION_UNSAFE) and nothing is granted. Absent functions are skipped.
 */
export const ACCOUNT_FUNCTIONS = Object.freeze([Object.freeze({
  name: "account_synthetic.consume_owner_claim",
  signature: "account_synthetic.consume_owner_claim(text,text,text,text,text)",
  module: "../../cloudflare-room/src/office-account-owner-bootstrap.mjs",
  check: "consumeFunctionState",
}), Object.freeze({
  // N1: the owner's task-request intake, default off (office-account-task-request.mjs).
  name: "account_synthetic.submit_task_request",
  signature: "account_synthetic.submit_task_request(text,text,text,text,text,text,text,text,text)",
  module: "../../cloudflare-room/src/office-account-task-request.mjs",
  check: "submitFunctionState",
}), Object.freeze({
  name: "account_synthetic.list_task_requests",
  signature: "account_synthetic.list_task_requests(text,text,text,text,text)",
  module: "../../cloudflare-room/src/office-account-task-request.mjs",
  check: "listFunctionState",
}), Object.freeze({
  // N3: the owner's read of Dot's decisions on their own requests.
  name: "account_synthetic.read_task_request_decisions",
  signature: "account_synthetic.read_task_request_decisions(text,text,text,text,text)",
  module: "../../cloudflare-room/src/office-room-task-request-triage.mjs",
  check: "ownerDecisionsFunctionState",
}), OWNER_MEETING_STATUS_ROLE_ENTRY]);
/**
 * N3: the functions seat_core may EXECUTE once they exist and pass their reviewed check: Dot's triage list and
 * decide. Only with at least one of them does seat_core also get USAGE on schema account_synthetic, which alone
 * reaches no table; the effective-privilege check still requires exactly this list.
 */
export const CORE_FUNCTIONS = Object.freeze([Object.freeze({
  name: "account_synthetic.triage_list_task_requests",
  signature: "account_synthetic.triage_list_task_requests(text,text,text)",
  module: "../../cloudflare-room/src/office-room-task-request-triage.mjs",
  check: "triageListFunctionState",
}), Object.freeze({
  name: "account_synthetic.triage_decide_task_request",
  signature: "account_synthetic.triage_decide_task_request(text,text,text,text,text,text,text[],text)",
  module: "../../cloudflare-room/src/office-room-task-request-triage.mjs",
  check: "triageDecideFunctionState",
}), Object.freeze({
  name: "account_synthetic.meeting_request_is_pending",
  signature: "account_synthetic.meeting_request_is_pending(text,text,text,text)",
  module: "../../cloudflare-room/src/office-room-meeting-thread-pg.mjs",
  check: "meetingRequestFunctionState",
})]);

/** E's reviewed check, consumeFunctionState(client), or null when its module or export is not in this tree. */
export async function loadFunctionCheck(hook) {
  try {
    const module = await import(new URL(hook.module, import.meta.url).href);
    return typeof module[hook.check] === "function" ? module[hook.check] : null;
  } catch (error) {
    if (error?.code === "ERR_MODULE_NOT_FOUND") return null;
    throw error;
  }
}

const TABLE_PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];
// The refresh and logout stores lock these rows with SELECT ... FOR SHARE, which needs UPDATE on some
// column. seat_account gets UPDATE on `environment` only for that, and a trigger rejects every UPDATE it
// makes to these tables (LOCK_GUARD); its session updates pass SESSION_GUARD's forward-only rules.
const LOCK_ONLY = ["accounts", "account_memberships", "account_workspace_mappings", "account_room_projections"]
  .map(name => "account_synthetic." + name);
const ACCOUNT_READS = ["accounts", "account_memberships", "account_offices", "account_sessions", "account_workspace_mappings",
  "account_room_projections", "account_test_seat_rooms"].map(name => "account_synthetic." + name);
// The optional MCP Events records (events.mjs): core's only, and only once `events enable` made the schema.
export const EVENTS_TABLE = "office_mcp_events.records";
/**
 * Exact table privileges per role, and column privileges where the table privilege is not granted.
 * `events` adds the events table for the core role; the account role never gets it.
 */
export function expectedPrivileges({ events = false } = {}) {
  return {
    [CORE_ROLE]: {
      tables: { "office_synthetic.room_anchors": ["DELETE", "INSERT", "SELECT", "UPDATE"],
        "office_synthetic.room_records": ["DELETE", "INSERT", "SELECT", "UPDATE"],
        ...(events === true ? { [EVENTS_TABLE]: ["DELETE", "INSERT", "SELECT", "UPDATE"] } : {}) },
      columns: {},
    },
    [ACCOUNT_ROLE]: {
      tables: { ...Object.fromEntries(ACCOUNT_READS.map(table => [table, ["SELECT"]])), "office_synthetic.room_records": ["SELECT"] },
      columns: { "account_synthetic.account_sessions": { UPDATE: ["idle_expires_at", "revoked_at"] },
        ...Object.fromEntries(LOCK_ONLY.map(table => [table, { UPDATE: ["environment"] }])) },
    },
  };
}
const USAGE = { [CORE_ROLE]: ["office_synthetic"], [ACCOUNT_ROLE]: ["account_synthetic", "office_synthetic"] };
const usageOf = (role, events) => role === CORE_ROLE && events ? [...USAGE[role], "office_mcp_events"] : USAGE[role];

/** A SCRAM-SHA-256 verifier (RFC 7677, PostgreSQL's stored form); the password itself is never sent. */
export function scramVerifier(password, { salt = randomBytes(16), iterations = 4096 } = {}) {
  if (typeof password !== "string" || password.length < 20) throw new TypeError("A long password is required");
  const salted = pbkdf2Sync(password.normalize("NFKC"), salt, iterations, 32, "sha256");
  const clientKey = createHmac("sha256", salted).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest();
  const serverKey = createHmac("sha256", salted).update("Server Key").digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${storedKey.toString("base64")}:${serverKey.toString("base64")}`;
}
const VERIFIER = /^SCRAM-SHA-256\$[0-9]{4,7}:[A-Za-z0-9+/=]{24}\$[A-Za-z0-9+/=]{44}:[A-Za-z0-9+/=]{44}$/;

const POLICY_ACCOUNT = "seat_account_bound_projection";
const POLICY_CORE = "seat_core_all";
const PROJECTION = `EXISTS (SELECT 1 FROM account_synthetic.account_test_seat_rooms b
    WHERE b.environment = room_records.environment AND b.office_id = room_records.office_id AND b.room_id = room_records.room_id)
  AND (room_records.record ~ '^task:[A-Za-z0-9][A-Za-z0-9._-]*$' OR room_records.record ~ '^event:[1-9][0-9]{0,15}$'
    OR room_records.record = 'seat-generation')`;
const POLICIES = {
  [POLICY_CORE]: { role: CORE_ROLE, cmd: "ALL", using: "true", check: "true" },
  [POLICY_ACCOUNT]: { role: ACCOUNT_ROLE, cmd: "SELECT", using: PROJECTION, check: null },
};
const createPolicy = (name, { role, cmd, using, check }) => `CREATE POLICY ${name} ON office_synthetic.room_records AS PERMISSIVE
  FOR ${cmd} TO ${role} USING (${using})${check === null ? "" : ` WITH CHECK (${check})`}`;

const LOCK_GUARD = "account_synthetic.seat_account_lock_only";
const SESSION_GUARD = "account_synthetic.seat_account_session_guard";
const GUARD_SQL = [
  `CREATE OR REPLACE FUNCTION ${LOCK_GUARD}() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  RAISE EXCEPTION 'seat_account may lock but not change %', TG_TABLE_NAME USING ERRCODE = '42501';
END $f$`,
  `CREATE OR REPLACE FUNCTION ${SESSION_GUARD}() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $f$
BEGIN
  -- Only forward: a revoked session stays revoked, idle expiry only grows and never passes expiry.
  IF OLD.revoked_at IS NOT NULL OR NEW.environment IS DISTINCT FROM OLD.environment
    OR NEW.token_hash IS DISTINCT FROM OLD.token_hash OR NEW.account_id IS DISTINCT FROM OLD.account_id
    OR NEW.csrf_hash IS DISTINCT FROM OLD.csrf_hash OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
    OR (NEW.revoked_at IS NULL AND NEW.idle_expires_at < OLD.idle_expires_at)
    OR NEW.idle_expires_at > OLD.expires_at
    OR (NEW.revoked_at IS NOT NULL AND NEW.idle_expires_at IS DISTINCT FROM OLD.idle_expires_at) THEN
    RAISE EXCEPTION 'seat_account session change refused' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $f$`,
  `REVOKE ALL ON FUNCTION ${LOCK_GUARD}() FROM PUBLIC`,
  `REVOKE ALL ON FUNCTION ${SESSION_GUARD}() FROM PUBLIC`,
];
const guardTriggers = () => [
  ...LOCK_ONLY.map(table => [table, "seat_account_lock_only", LOCK_GUARD]),
  ["account_synthetic.account_sessions", "seat_account_session_guard", SESSION_GUARD],
];

async function within(pool, work) {
  const client = await pool.connect();
  let broken = false;
  try {
    return await work(client);
  } catch (error) {
    broken = true;
    throw error;
  } finally {
    client.release(broken);
  }
}

async function roleState(client, role) {
  const { rows: [row] } = await client.query(`SELECT rolsuper::text, rolinherit::text, rolcreaterole::text, rolcreatedb::text,
      rolcanlogin::text, rolreplication::text, rolbypassrls::text, rolconnlimit::text,
      (SELECT count(*) FROM pg_catalog.pg_auth_members m WHERE m.member = r.oid OR m.roleid = r.oid)::text AS memberships
    FROM pg_catalog.pg_roles r WHERE r.rolname = $1`, [role]);
  return row;
}
function safeRole(row, role) {
  return row.rolsuper === "false" && row.rolinherit === "false" && row.rolcreaterole === "false" && row.rolcreatedb === "false" &&
    row.rolcanlogin === "true" && row.rolreplication === "false" && row.rolbypassrls === "false" &&
    row.rolconnlimit === String(LIMITS[role]) && row.memberships === "0";
}

/**
 * N7 B6.1, read-only, on the role's own connection: { safe: true } only when this session is exactly `role` (session and
 * current user) and the role still meets the invariant migrateRole keeps (safeRole): no membership in either direction,
 * so none indirect and no admin, INHERIT or SET option on any; NOINHERIT; no superuser, create-role, create-database,
 * replication or RLS-bypass attribute; login; its exact connection limit. Otherwise { safe: false, reason }. Changes nothing.
 */
export async function checkSessionRole({ pool, role }) {
  if (![CORE_ROLE, ACCOUNT_ROLE].includes(role)) throw new TypeError("Unknown role");
  return within(pool, async client => {
    const { rows: [who] } = await client.query("SELECT session_user::text AS session, current_user::text AS current");
    if (who.session !== role || who.current !== role) return { safe: false, reason: "not_session_role" };
    const row = await roleState(client, role);
    return row && safeRole(row, role) ? { safe: true } : { safe: false, reason: "role_unsafe" };
  });
}

const USER_SCHEMA = "n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'";

/**
 * What the role can effectively do, through any path, in this database:
 * { tables: { t: [priv] }, columns: { t: { priv: [col] } } (only where the table
 * privilege itself is absent), sequences, schemas, functions, databases }.
 */
export async function effectivePrivileges(client, role) {
  const tables = {}, columns = {};
  const { rows: relations } = await client.query(`SELECT c.oid, n.nspname || '.' || c.relname AS t, c.relkind
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE ${USER_SCHEMA} AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S') ORDER BY 2`);
  const sequences = [];
  for (const { oid, t, relkind } of relations) {
    if (relkind === "S") {
      const { rows: [row] } = await client.query(
        "SELECT pg_catalog.has_sequence_privilege($1, $2::oid, 'USAGE,SELECT,UPDATE')::text AS any", [role, oid]);
      if (row.any === "true") sequences.push(t);
      continue;
    }
    const { rows: [row] } = await client.query(`SELECT ${TABLE_PRIVILEGES.map((p, i) =>
      `pg_catalog.has_table_privilege($1, $2::oid, '${p}')::text AS p${i}`).join(", ")}`, [role, oid]);
    const granted = TABLE_PRIVILEGES.filter((p, i) => row["p" + i] === "true");
    if (granted.length) tables[t] = granted;
    const { rows: cols } = await client.query(`SELECT a.attname AS col,
        pg_catalog.has_column_privilege($1, $2::oid, a.attnum, 'SELECT')::text AS s,
        pg_catalog.has_column_privilege($1, $2::oid, a.attnum, 'INSERT')::text AS i,
        pg_catalog.has_column_privilege($1, $2::oid, a.attnum, 'UPDATE')::text AS u,
        pg_catalog.has_column_privilege($1, $2::oid, a.attnum, 'REFERENCES')::text AS r
      FROM pg_catalog.pg_attribute a WHERE a.attrelid = $2::oid AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, [role, oid]);
    for (const [key, p] of [["s", "SELECT"], ["i", "INSERT"], ["u", "UPDATE"], ["r", "REFERENCES"]]) {
      if (granted.includes(p)) continue;
      const list = cols.filter(c => c[key] === "true").map(c => c.col);
      if (list.length) (columns[t] ??= {})[p] = list;
    }
  }
  const { rows: [other] } = await client.query(`SELECT
      (SELECT coalesce(string_agg(n.nspname, ',' ORDER BY n.nspname), '') FROM pg_catalog.pg_namespace n
        WHERE ${USER_SCHEMA} AND pg_catalog.has_schema_privilege($1, n.oid, 'USAGE')) AS usage,
      (SELECT coalesce(string_agg(n.nspname, ',' ORDER BY n.nspname), '') FROM pg_catalog.pg_namespace n
        WHERE ${USER_SCHEMA} AND pg_catalog.has_schema_privilege($1, n.oid, 'CREATE')) AS schema_create,
      (SELECT coalesce(string_agg(p.oid::regprocedure::text, ';' ORDER BY p.oid::regprocedure::text), '')
        FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE ${USER_SCHEMA} AND pg_catalog.has_function_privilege($1, p.oid, 'EXECUTE')) AS functions,
      (SELECT coalesce(string_agg(d.datname, ',' ORDER BY d.datname), '') FROM pg_catalog.pg_database d
        WHERE d.datallowconn AND pg_catalog.has_database_privilege($1, d.oid, 'CONNECT')) AS connect,
      (SELECT coalesce(string_agg(d.datname, ',' ORDER BY d.datname), '') FROM pg_catalog.pg_database d
        WHERE pg_catalog.has_database_privilege($1, d.oid, 'CREATE') OR pg_catalog.has_database_privilege($1, d.oid, 'TEMPORARY')) AS db_write`,
  [role]);
  const list = (text, separator = ",") => text === "" ? [] : text.split(separator);
  return { tables, columns, sequences, schemas: list(other.usage), schemaCreate: list(other.schema_create),
    functions: list(other.functions, ";"), connect: list(other.connect), databaseWrite: list(other.db_write) };
}

/** Grant options held by the role or PUBLIC anywhere, and anything the role owns. */
async function grantOptionsAndOwnership(client, role) {
  const { rows: [row] } = await client.query(`WITH r AS (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = $1)
    SELECT
      (SELECT count(*) FROM pg_catalog.pg_class c, LATERAL pg_catalog.aclexplode(c.relacl) a
        WHERE c.relacl IS NOT NULL AND a.is_grantable AND (a.grantee = (SELECT oid FROM r) OR a.grantee = 0))
      + (SELECT count(*) FROM pg_catalog.pg_attribute att, LATERAL pg_catalog.aclexplode(att.attacl) a
        WHERE att.attacl IS NOT NULL AND a.is_grantable AND (a.grantee = (SELECT oid FROM r) OR a.grantee = 0))
      + (SELECT count(*) FROM pg_catalog.pg_namespace n, LATERAL pg_catalog.aclexplode(n.nspacl) a
        WHERE n.nspacl IS NOT NULL AND a.is_grantable AND (a.grantee = (SELECT oid FROM r) OR a.grantee = 0))
      + (SELECT count(*) FROM pg_catalog.pg_proc p, LATERAL pg_catalog.aclexplode(p.proacl) a
        WHERE p.proacl IS NOT NULL AND a.is_grantable AND (a.grantee = (SELECT oid FROM r) OR a.grantee = 0))
      + (SELECT count(*) FROM pg_catalog.pg_database d, LATERAL pg_catalog.aclexplode(d.datacl) a
        WHERE d.datacl IS NOT NULL AND a.is_grantable AND (a.grantee = (SELECT oid FROM r) OR a.grantee = 0)) AS options,
      (SELECT count(*) FROM pg_catalog.pg_class WHERE relowner = (SELECT oid FROM r))
      + (SELECT count(*) FROM pg_catalog.pg_namespace WHERE nspowner = (SELECT oid FROM r))
      + (SELECT count(*) FROM pg_catalog.pg_proc WHERE proowner = (SELECT oid FROM r))
      + (SELECT count(*) FROM pg_catalog.pg_type WHERE typowner = (SELECT oid FROM r))
      + (SELECT count(*) FROM pg_catalog.pg_database WHERE datdba = (SELECT oid FROM r))
      + (SELECT count(*) FROM pg_catalog.pg_default_acl WHERE defaclrole = (SELECT oid FROM r)) AS owned`, [role]);
  return { options: Number(row.options), owned: Number(row.owned) };
}

const sorted = value => Array.isArray(value) ? [...value].sort() :
  value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])])) : value;
const same = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

/**
 * The hook functions that exist and pass E's reviewed check and this module's own:
 * one function of that name, SECURITY DEFINER, proconfig exactly search_path=pg_catalog, pg_temp,
 * the expected signature, no PUBLIC EXECUTE. Returns the signatures to grant.
 */
async function hookFunctions(client, role, functions, loadCheck) {
  const present = [];
  for (const hook of functions) {
    const [schema, name] = hook.name.split(".");
    const { rows } = await client.query(`SELECT p.oid::regprocedure::text AS sig, p.prosecdef::text AS definer,
        pg_catalog.array_to_string(p.proconfig, '|') AS config,
        pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE')::text AS public_execute
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = $1 AND p.proname = $2`, [schema, name]);
    if (!rows.length) continue;
    const check = await loadCheck(hook);
    if (typeof check !== "function") throw coded("E_FUNCTION_UNSAFE");
    const state = await check(client);
    const [row] = rows;
    if (state !== "current" || rows.length !== 1 || row.sig !== hook.signature || row.definer !== "true" ||
      row.config !== "search_path=pg_catalog, pg_temp" || row.public_execute !== "false") throw coded("E_FUNCTION_UNSAFE");
    present.push(hook.signature);
  }
  return present;
}

/** The two room_records policies exactly as this module would create them, compared through PostgreSQL's own deparse. */
async function checkPolicies(client) {
  const { rows: [rls] } = await client.query(`SELECT relrowsecurity::text AS on FROM pg_catalog.pg_class
    WHERE oid = 'office_synthetic.room_records'::regclass`);
  if (rls.on !== "true") throw coded("E_POLICY_UNEXPECTED");
  const read = async () => (await client.query(`SELECT policyname, permissive, roles::text AS roles, cmd, qual, with_check
    FROM pg_catalog.pg_policies WHERE schemaname = 'office_synthetic' AND tablename = 'room_records' ORDER BY policyname`)).rows;
  const actual = await read();
  for (const row of actual) {
    const spec = POLICIES[row.policyname];
    if (!spec) throw coded("E_POLICY_UNEXPECTED");
    // Build the canonical definition under a throwaway name and let PostgreSQL deparse it.
    await client.query("SAVEPOINT policy_probe");
    try {
      await client.query(createPolicy("seat_policy_probe", spec));
      const probe = (await read()).find(p => p.policyname === "seat_policy_probe");
      if (row.permissive !== "PERMISSIVE" || row.roles !== probe.roles || row.cmd !== probe.cmd || row.qual !== probe.qual ||
        row.with_check !== probe.with_check) throw coded("E_POLICY_UNEXPECTED");
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT policy_probe");
    }
  }
}

/**
 * Creates or checks one role (core or account), sets its password (verifier only),
 * grants exactly its list, creates its room_records policy if absent, then checks
 * its effective privileges in the same transaction. The account role needs the
 * Account board table (account migrate) first. Returns { role, status, functions? }.
 */
export async function migrateRole({ pool, role, password, database = DATABASE, functions = ACCOUNT_FUNCTIONS,
  coreFunctions = CORE_FUNCTIONS, loadCheck = loadFunctionCheck }) {
  if (![CORE_ROLE, ACCOUNT_ROLE].includes(role)) throw new TypeError("Unknown role");
  const verifier = scramVerifier(password);
  if (!VERIFIER.test(verifier)) throw coded("E_VERIFIER");
  return within(pool, async client => {
    await client.query("BEGIN");
    try {
      await client.query("SET LOCAL lock_timeout = '5s'");
      await client.query("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('ai-office:db-roles'))");
      const { rows: [who] } = await client.query(`SELECT current_database() AS db,
          (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user)::text AS super,
          (pg_catalog.to_regclass('office_synthetic.room_records') IS NOT NULL)::text AS rooms,
          (pg_catalog.to_regclass('account_synthetic.account_test_seat_rooms') IS NOT NULL)::text AS board,
          (pg_catalog.to_regclass('${EVENTS_TABLE}') IS NOT NULL)::text AS events`);
      if (who.db !== database || who.super !== "true") throw coded("E_NOT_OPERATOR");
      if (who.rooms !== "true" || (role === ACCOUNT_ROLE && who.board !== "true")) throw coded("E_PREREQUISITE");
      const events = role === CORE_ROLE && who.events === "true";
      const before = await roleState(client, role);
      if (before && !safeRole(before, role)) throw coded("E_ROLE_UNSAFE");
      const attributes = `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT CONNECTION LIMIT ${LIMITS[role]}`;
      await client.query(`${before ? "ALTER" : "CREATE"} ROLE ${role} ${attributes} PASSWORD '${verifier}'`);
      // This cluster's databases and schema public hold no data of anyone else's: drop PUBLIC's defaults there.
      await client.query(`REVOKE ALL ON DATABASE ${database} FROM PUBLIC`);
      await client.query("REVOKE CONNECT, TEMPORARY ON DATABASE postgres, template1 FROM PUBLIC");
      await client.query("REVOKE ALL ON SCHEMA public FROM PUBLIC");
      await client.query(`GRANT CONNECT ON DATABASE ${database} TO ${role}`);
      await client.query(`GRANT USAGE ON SCHEMA ${usageOf(role, events).join(", ")} TO ${role}`);
      const expected = expectedPrivileges({ events })[role];
      for (const [table, privileges] of Object.entries(expected.tables)) await client.query(`GRANT ${privileges.join(", ")} ON ${table} TO ${role}`);
      for (const [table, kinds] of Object.entries(expected.columns)) {
        for (const [kind, cols] of Object.entries(kinds)) await client.query(`GRANT ${kind} (${cols.join(", ")}) ON ${table} TO ${role}`);
      }
      if (role === ACCOUNT_ROLE) {
        for (const sql of GUARD_SQL) await client.query(sql);
        for (const [table, trigger, fn] of guardTriggers()) {
          await client.query(`DROP TRIGGER IF EXISTS ${trigger} ON ${table}`);
          await client.query(`CREATE TRIGGER ${trigger} BEFORE UPDATE ON ${table} FOR EACH ROW
            WHEN (current_user = '${ACCOUNT_ROLE}') EXECUTE FUNCTION ${fn}()`);
        }
      }
      const hooks = await hookFunctions(client, role, role === ACCOUNT_ROLE ? functions : coreFunctions, loadCheck);
      // seat_core reaches a function in account_synthetic only with USAGE on that schema, and only when it has one.
      const schemas = role === CORE_ROLE && hooks.length ? [...usageOf(role, events), "account_synthetic"] : usageOf(role, events);
      if (role === CORE_ROLE && hooks.length) await client.query(`GRANT USAGE ON SCHEMA account_synthetic TO ${role}`);
      for (const signature of hooks) await client.query(`GRANT EXECUTE ON FUNCTION ${signature} TO ${role}`);
      // Row-level security on room_records; the superuser owner bypasses it, the roles do not.
      // Once any policy exists, row-level security switched off by someone is refused, not switched back on.
      const { rows: [rls] } = await client.query(`SELECT c.relrowsecurity::text AS on, (SELECT count(*) FROM pg_catalog.pg_policies
          WHERE schemaname = 'office_synthetic' AND tablename = 'room_records')::text AS policies
        FROM pg_catalog.pg_class c WHERE c.oid = 'office_synthetic.room_records'::regclass`);
      if (rls.on !== "true" && rls.policies !== "0") throw coded("E_POLICY_UNEXPECTED");
      await client.query("ALTER TABLE office_synthetic.room_records ENABLE ROW LEVEL SECURITY");
      const policy = role === CORE_ROLE ? POLICY_CORE : POLICY_ACCOUNT;
      const { rows: existing } = await client.query(`SELECT 1 FROM pg_catalog.pg_policies
        WHERE schemaname = 'office_synthetic' AND tablename = 'room_records' AND policyname = $1`, [policy]);
      if (!existing.length) await client.query(createPolicy(policy, POLICIES[policy]));
      await checkPolicies(client);
      // What the role can effectively reach must be exactly the list: nothing through PUBLIC or elsewhere.
      const { options, owned } = await grantOptionsAndOwnership(client, role);
      if (owned) throw coded("E_OWNERSHIP");
      if (options) throw coded("E_GRANT_OPTION");
      const actual = await effectivePrivileges(client, role);
      const want = { tables: expected.tables, columns: expected.columns, sequences: [], schemas, schemaCreate: [],
        functions: hooks, connect: [database], databaseWrite: [] };
      if (!same(actual, want)) throw coded("E_EFFECTIVE_PRIVILEGE");
      await client.query("COMMIT");
      return { role, status: before ? "present" : "created", ...(role === ACCOUNT_ROLE ? { functions: hooks.length ? hooks : "none" } : {}),
        ...(role === CORE_ROLE && hooks.length ? { functions: hooks } : {}),
        ...(events ? { events: "granted" } : {}) };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
}

// pg_hba: the init-time line lists seat_test only; the roles need their own TCP login.
export const HBA_BEFORE = "local all seat_test trust\nhost office_seat_test seat_test samenet scram-sha-256\n";
export const HBA_AFTER = `local all seat_test trust\nhost office_seat_test seat_test,${CORE_ROLE},${ACCOUNT_ROLE} samenet scram-sha-256\n`;

/** Replaces pg_hba.conf only when it is exactly the init-time file; atomic and fsynced. */
export function updateHba(pgData) {
  const path = join(pgData, "pg_hba.conf");
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw coded("E_HBA_UNEXPECTED");
  }
  let text;
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0 || info.size > 4096) throw coded("E_HBA_UNEXPECTED");
    text = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  if (text === HBA_AFTER) return "present";
  if (text !== HBA_BEFORE) throw coded("E_HBA_UNEXPECTED");
  const temp = join(dirname(path), `pg_hba.conf.new-${process.pid}`);
  const out = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(out, HBA_AFTER);
    fsyncSync(out);
  } finally {
    closeSync(out);
  }
  renameSync(temp, path);
  const dir = openSync(dirname(path), constants.O_RDONLY);
  try { fsyncSync(dir); } finally { closeSync(dir); }
  return "updated";
}
