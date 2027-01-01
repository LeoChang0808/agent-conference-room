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
//                 With package E's claims table present: SELECT and
//                 UPDATE (consumed_at) on it, and INSERT on account_sessions.
//
// migrateRole runs as the superuser in one transaction under an advisory lock.
// Roles are created NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
// NOINHERIT with a connection limit. An existing role with other attributes, any
// role membership, or any privilege beyond the list is refused (E_ROLE_UNSAFE) and
// nothing changes. Passwords reach the server only as SCRAM-SHA-256 verifiers.
import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { DATABASE } from "./layout.mjs";

export const CORE_ROLE = "seat_core";
export const ACCOUNT_ROLE = "seat_account";
export const CLAIMS_TABLE = "account_synthetic.account_session_claims";
const LIMITS = { [CORE_ROLE]: 12, [ACCOUNT_ROLE]: 6 };
const coded = code => Object.assign(new Error(code), { code });

// Exact table privileges per role. Column privileges are listed separately.
const ACCOUNT_READS = ["accounts", "account_memberships", "account_offices", "account_sessions", "account_workspace_mappings",
  "account_room_projections", "account_test_seat_rooms"].map(name => "account_synthetic." + name);
export function expectedPrivileges({ claims = false } = {}) {
  return {
    [CORE_ROLE]: {
      tables: { "office_synthetic.room_anchors": ["DELETE", "INSERT", "SELECT", "UPDATE"],
        "office_synthetic.room_records": ["DELETE", "INSERT", "SELECT", "UPDATE"] },
      columns: {},
    },
    [ACCOUNT_ROLE]: {
      tables: { ...Object.fromEntries(ACCOUNT_READS.map(table => [table, ["SELECT"]])),
        "office_synthetic.room_records": ["SELECT"],
        ...(claims ? { [CLAIMS_TABLE]: ["SELECT"], "account_synthetic.account_sessions": ["INSERT", "SELECT"] } : {}) },
      columns: { "account_synthetic.account_sessions": { UPDATE: ["idle_expires_at", "revoked_at"] },
        ...(claims ? { [CLAIMS_TABLE]: { UPDATE: ["consumed_at"] } } : {}) },
    },
  };
}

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

/** Every table and column privilege granted to the role itself in this database, as { tables, columns }. */
export async function actualPrivileges(client, role) {
  const { rows: tableRows } = await client.query(`SELECT n.nspname || '.' || c.relname AS t, a.privilege_type AS p
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace,
      LATERAL pg_catalog.aclexplode(c.relacl) a
    WHERE c.relacl IS NOT NULL AND a.grantee = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = $1) ORDER BY 1, 2`, [role]);
  const { rows: columnRows } = await client.query(`SELECT n.nspname || '.' || c.relname AS t, a.privilege_type AS p, att.attname AS col
    FROM pg_catalog.pg_attribute att JOIN pg_catalog.pg_class c ON c.oid = att.attrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace, LATERAL pg_catalog.aclexplode(att.attacl) a
    WHERE att.attacl IS NOT NULL AND a.grantee = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = $1) ORDER BY 1, 2, 3`, [role]);
  const tables = {}, columns = {};
  for (const { t, p } of tableRows) (tables[t] ??= []).push(p);
  for (const { t, p, col } of columnRows) ((columns[t] ??= {})[p] ??= []).push(col);
  return { tables, columns };
}

/** The schemas the role may use, and whether it may create anything or make temporary tables. */
async function otherPrivileges(client, role) {
  const { rows: [row] } = await client.query(`SELECT
      (SELECT coalesce(string_agg(n.nspname, ',' ORDER BY n.nspname), '') FROM pg_catalog.pg_namespace n
        WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
          AND pg_catalog.has_schema_privilege($1, n.oid, 'USAGE')) AS usage,
      (SELECT count(*) FROM pg_catalog.pg_namespace n WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
        AND pg_catalog.has_schema_privilege($1, n.oid, 'CREATE'))::text AS schema_create,
      pg_catalog.has_database_privilege($1, current_database(), 'CREATE')::text AS db_create,
      pg_catalog.has_database_privilege($1, current_database(), 'TEMP')::text AS db_temp,
      (SELECT coalesce(string_agg(d.datname, ',' ORDER BY d.datname), '') FROM pg_catalog.pg_database d
        WHERE d.datallowconn AND pg_catalog.has_database_privilege($1, d.oid, 'CONNECT')) AS connect`, [role]);
  return row;
}
const USAGE = { [CORE_ROLE]: "office_synthetic", [ACCOUNT_ROLE]: "account_synthetic,office_synthetic" };

const same = (a, b) => JSON.stringify(sortDeep(a)) === JSON.stringify(sortDeep(b));
function sortDeep(value) {
  if (Array.isArray(value)) return [...value].sort();
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortDeep(value[key])]));
  return value;
}

/**
 * Creates or checks one role (core or account), sets its password (verifier only),
 * applies exactly its grants and its room_records policy, and verifies the result
 * in the same transaction. The account role needs the Account board table
 * (account migrate) first. Returns { role, status, claims? }.
 */
export async function migrateRole({ pool, role, password, database = DATABASE }) {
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
          (pg_catalog.to_regclass('${CLAIMS_TABLE}') IS NOT NULL)::text AS claims`);
      if (who.db !== database || who.super !== "true") throw coded("E_NOT_OPERATOR");
      if (who.rooms !== "true" || (role === ACCOUNT_ROLE && who.board !== "true")) throw coded("E_PREREQUISITE");
      const claims = role === ACCOUNT_ROLE && who.claims === "true";
      const before = await roleState(client, role);
      if (before && !safeRole(before, role)) throw coded("E_ROLE_UNSAFE");
      const attributes = `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT CONNECTION LIMIT ${LIMITS[role]}`;
      await client.query(`${before ? "ALTER" : "CREATE"} ROLE ${role} ${attributes} PASSWORD '${verifier}'`);
      // Connection only to this database; PUBLIC keeps nothing here or in schema public.
      await client.query(`REVOKE ALL ON DATABASE ${database} FROM PUBLIC`);
      // The cluster is this runtime's alone: the maintenance databases take no PUBLIC logins either.
      await client.query("REVOKE CONNECT, TEMPORARY ON DATABASE postgres, template1 FROM PUBLIC");
      await client.query("REVOKE ALL ON SCHEMA public FROM PUBLIC");
      await client.query(`GRANT CONNECT ON DATABASE ${database} TO ${role}`);
      await client.query(`GRANT USAGE ON SCHEMA ${USAGE[role].split(",").join(", ")} TO ${role}`);
      const expected = expectedPrivileges({ claims })[role];
      for (const [table, privileges] of Object.entries(expected.tables)) await client.query(`GRANT ${privileges.join(", ")} ON ${table} TO ${role}`);
      for (const [table, kinds] of Object.entries(expected.columns)) {
        for (const [kind, cols] of Object.entries(kinds)) await client.query(`GRANT ${kind} (${cols.join(", ")}) ON ${table} TO ${role}`);
      }
      // Row-level security on room_records: the superuser owner bypasses it, the roles do not.
      const policy = role === CORE_ROLE ? POLICY_CORE : POLICY_ACCOUNT;
      await client.query("ALTER TABLE office_synthetic.room_records ENABLE ROW LEVEL SECURITY");
      await client.query(`DROP POLICY IF EXISTS ${policy} ON office_synthetic.room_records`);
      await client.query(role === CORE_ROLE
        ? `CREATE POLICY ${policy} ON office_synthetic.room_records FOR ALL TO ${CORE_ROLE} USING (true) WITH CHECK (true)`
        : `CREATE POLICY ${policy} ON office_synthetic.room_records FOR SELECT TO ${ACCOUNT_ROLE} USING (${PROJECTION})`);
      const { rows: policies } = await client.query(`SELECT policyname FROM pg_catalog.pg_policies
        WHERE schemaname = 'office_synthetic' AND tablename = 'room_records'`);
      if (policies.some(row => ![POLICY_ACCOUNT, POLICY_CORE].includes(row.policyname))) throw coded("E_POLICY_UNEXPECTED");
      // Exactly the listed privileges, nothing else (an earlier manual grant is refused, not revoked).
      const other = await otherPrivileges(client, role);
      if (!same(await actualPrivileges(client, role), expected) || other.usage !== USAGE[role] ||
        other.schema_create !== "0" || other.db_create !== "false" || other.db_temp !== "false" || other.connect !== database) {
        throw coded("E_ROLE_UNSAFE");
      }
      await client.query("COMMIT");
      return { role, status: before ? "present" : "created", ...(role === ACCOUNT_ROLE ? { claims: claims ? "granted" : "absent" } : {}) };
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
