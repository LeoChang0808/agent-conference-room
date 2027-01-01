// The least-privilege roles on a real, private PostgreSQL (the repository's test
// cluster: Unix socket, trust logins, no TCP port), with fake data only. Logging
// in as each role over the socket shows what that role itself can and cannot do.
// Password (SCRAM) logins over TCP are not exercised here; see ACCOUNT-DB-ROLES.md.
import assert from "node:assert/strict";
import { mkdtemp, readFile, symlink, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Pool } from "../../cloudflare-room/test/support/pg-test-client.mjs";
import { startCluster } from "../../cloudflare-room/test/support/pg-test-cluster.mjs";
import { checkTestSeatBinding, migrateTestSeatBoard, bindTestSeatRoom } from "../../cloudflare-room/src/office-account-test-seat-setup.mjs";
import { ACCOUNT_ROLE, CORE_ROLE, HBA_AFTER, HBA_BEFORE, actualPrivileges, expectedPrivileges, migrateRole, scramVerifier,
  updateHba } from "./db-roles.mjs";

const DB = "office_seat_test";
const PASSWORD = { core: "core-fixture-password-not-secret-000", account: "account-fixture-password-not-secret-0" };
const ROOM = ["test", "office-test-fix", "room-test-fix"], OTHER = ["test", "office-test-fix", "room-test-other"];

async function query(pool, sql, values) {
  const client = await pool.connect();
  try {
    return await client.query(sql, values);
  } finally {
    client.release();
  }
}
const code = async promise => { try { await promise; return "ok"; } catch (error) { return error.code; } };
const schemaStatements = text => text.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean);

test("least-privilege core and account roles on a real PostgreSQL", async t => {
  const cluster = await startCluster();
  const pools = [];
  const open = (user = "synthetic") => { const pool = new Pool({ host: cluster.host, port: 5432, user, database: DB, max: 2 }); pools.push(pool); return pool; };
  t.after(async () => {
    await Promise.allSettled(pools.map(pool => pool.end()));
    await cluster.remove();
  });
  const admin = cluster.admin();
  pools.push(admin);
  await query(admin, `CREATE DATABASE ${DB}`);
  const su = open();
  for (const sql of schemaStatements(await readFile(new URL("../../cloudflare-room/schema/office-room-storage-postgres.sql", import.meta.url), "utf8"))) {
    await query(su, sql);
  }
  // Fake room data: one room that will be bound, one that will not.
  for (const room of [ROOM, OTHER]) {
    await query(su, "INSERT INTO office_synthetic.room_anchors VALUES ($1, $2, $3)", room);
    for (const record of ["task:t1", "event:1", "seat-generation", "seat-credential:abc123", "recovery-cursor:dot", "receipt:1:dot", "grants"]) {
      await query(su, "INSERT INTO office_synthetic.room_records VALUES ($1, $2, $3, $4, '{\"fake\":true}'::json)", [...room, record]);
    }
  }

  await t.test("the verifier matches PostgreSQL's own SCRAM-SHA-256 for the same salt", async () => {
    await query(su, "SET password_encryption = 'scram-sha-256'");
    await query(su, "CREATE ROLE scram_probe PASSWORD 'fixture-password-for-scram-check'");
    const { rows: [row] } = await query(su, "SELECT rolpassword FROM pg_catalog.pg_authid WHERE rolname = 'scram_probe'");
    const [, iterations, salt] = /^SCRAM-SHA-256\$(\d+):([^$]+)\$/.exec(row.rolpassword);
    assert.equal(scramVerifier("fixture-password-for-scram-check", { salt: Buffer.from(salt, "base64"), iterations: Number(iterations) }),
      row.rolpassword);
    await query(su, "DROP ROLE scram_probe");
  });

  await t.test("only the superuser may migrate, and the account role needs the Account board first", async () => {
    const created = await migrateRole({ pool: su, role: CORE_ROLE, password: PASSWORD.core, database: DB });
    assert.deepEqual(created, { role: CORE_ROLE, status: "created" });
    assert.deepEqual(await migrateRole({ pool: su, role: CORE_ROLE, password: PASSWORD.core, database: DB }),
      { role: CORE_ROLE, status: "present" });
    assert.equal(await code(migrateRole({ pool: su, role: ACCOUNT_ROLE, password: PASSWORD.account, database: DB })), "E_PREREQUISITE");
    assert.equal(await code(migrateRole({ pool: open(CORE_ROLE), role: CORE_ROLE, password: PASSWORD.core, database: DB })), "E_NOT_OPERATOR");
    assert.equal(await code(migrateRole({ pool: su, role: CORE_ROLE, password: PASSWORD.core, database: "postgres" })), "E_NOT_OPERATOR");
    const { rows: [attrs] } = await query(su, `SELECT rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolreplication,
      rolbypassrls, rolconnlimit FROM pg_catalog.pg_roles WHERE rolname = $1`, [CORE_ROLE]);
    assert.deepEqual(attrs, { rolsuper: "f", rolinherit: "f", rolcreaterole: "f", rolcreatedb: "f", rolcanlogin: "t", rolreplication: "f",
      rolbypassrls: "f", rolconnlimit: "12" });
  });

  await t.test("seat_core reads and writes room records and nothing else", async () => {
    const core = open(CORE_ROLE);
    assert.equal((await query(core, "SELECT count(*)::text AS n FROM office_synthetic.room_records")).rows[0].n, "14");
    await query(core, "INSERT INTO office_synthetic.room_records VALUES ($1, $2, $3, 'task:t2', '{}'::json)", ROOM);
    await query(core, "UPDATE office_synthetic.room_records SET value = '{\"v\":2}'::json WHERE room_id = $1 AND record = 'task:t2'", [ROOM[2]]);
    await query(core, "DELETE FROM office_synthetic.room_records WHERE room_id = $1 AND record = 'task:t2'", [ROOM[2]]);
    for (const sql of ["CREATE TABLE office_synthetic.x (a int)", "CREATE TABLE public.x (a int)", "CREATE TEMP TABLE x (a int)",
      "ALTER TABLE office_synthetic.room_records DISABLE ROW LEVEL SECURITY", "CREATE ROLE x"]) {
      assert.match(await code(query(core, sql)), /^42501$/, sql);
    }
    const otherDb = new Pool({ host: cluster.host, port: 5432, user: CORE_ROLE, database: "postgres", max: 1 });
    pools.push(otherDb);
    assert.notEqual(await code(query(otherDb, "SELECT 1")), "ok", "no connection to another database");
  });

  await t.test("seat_account sees only the bound room's task, event and seat-generation rows", async () => {
    for (const sql of schemaStatements(await readFile(new URL("../../cloudflare-room/schema/office-account-read-postgres.sql", import.meta.url), "utf8"))) {
      await query(su, sql);
    }
    await migrateTestSeatBoard({ pool: su });
    await query(su, "INSERT INTO account_synthetic.account_offices VALUES ('test', 'office-acct-fix')");
    await bindTestSeatRoom({ pool: su, environment: "test", accountOfficeId: "office-acct-fix", officeId: ROOM[1], roomId: ROOM[2] });
    await query(su, "INSERT INTO account_synthetic.accounts VALUES ('test', 'acct-fix', NULL)");
    await query(su, "INSERT INTO account_synthetic.account_sessions VALUES ('test', $1, 'acct-fix', $2, 100, 50, NULL)",
      ["a".repeat(64), "b".repeat(64)]);
    const result = await migrateRole({ pool: su, role: ACCOUNT_ROLE, password: PASSWORD.account, database: DB });
    assert.deepEqual(result, { role: ACCOUNT_ROLE, status: "created", claims: "absent" });
    const account = open(ACCOUNT_ROLE);
    const { rows } = await query(account, "SELECT room_id, record FROM office_synthetic.room_records ORDER BY room_id, record");
    assert.deepEqual(rows.map(r => `${r.room_id}/${r.record}`), [`${ROOM[2]}/event:1`, `${ROOM[2]}/seat-generation`, `${ROOM[2]}/task:t1`]);
    // The shared binding check works as this role.
    assert.deepEqual(await checkTestSeatBinding({ pool: account, environment: "test", accountOfficeId: "office-acct-fix",
      officeId: ROOM[1], roomId: ROOM[2] }), { bound: true });
    for (const sql of [
      "INSERT INTO office_synthetic.room_records VALUES ('test', 'office-test-fix', 'room-test-fix', 'task:x', '{}'::json)",
      "UPDATE office_synthetic.room_records SET value = '{}'::json",
      "DELETE FROM office_synthetic.room_records",
      "SELECT * FROM office_synthetic.room_anchors",
      "UPDATE account_synthetic.account_sessions SET account_id = 'x'",
      "UPDATE account_synthetic.account_sessions SET expires_at = 1",
      "DELETE FROM account_synthetic.account_sessions",
      `INSERT INTO account_synthetic.account_sessions VALUES ('test', '${"c".repeat(64)}', 'acct-fix', '${"d".repeat(64)}', 1, 1, NULL)`,
      "INSERT INTO account_synthetic.account_offices VALUES ('test', 'office-x')",
      "UPDATE account_synthetic.account_test_seat_rooms SET room_id = 'room-test-other'",
      "CREATE TEMP TABLE x (a int)",
    ]) assert.equal(await code(query(account, sql)), "42501", sql);
    // Refresh and revoke: only the two session columns.
    await query(account, "UPDATE account_synthetic.account_sessions SET idle_expires_at = 60 WHERE token_hash = $1", ["a".repeat(64)]);
    await query(account, "UPDATE account_synthetic.account_sessions SET revoked_at = 70 WHERE token_hash = $1", ["a".repeat(64)]);
    assert.deepEqual((await query(su, "SELECT idle_expires_at::text, revoked_at::text FROM account_synthetic.account_sessions")).rows,
      [{ idle_expires_at: "60", revoked_at: "70" }]);
    // The superuser owner is unaffected by row-level security.
    assert.equal((await query(su, "SELECT count(*)::text AS n FROM office_synthetic.room_records")).rows[0].n, "14");
  });

  await t.test("package E's claims table, once present, adds exactly its grants on a re-run", async () => {
    await query(su, `CREATE TABLE account_synthetic.account_session_claims (environment text NOT NULL, claim_hash text NOT NULL,
      account_id text NOT NULL, expires_at bigint NOT NULL, consumed_at bigint, PRIMARY KEY (environment, claim_hash))`);
    assert.deepEqual(await migrateRole({ pool: su, role: ACCOUNT_ROLE, password: PASSWORD.account, database: DB }),
      { role: ACCOUNT_ROLE, status: "present", claims: "granted" });
    const account = open(ACCOUNT_ROLE);
    await query(su, "INSERT INTO account_synthetic.account_session_claims VALUES ('test', 'h1', 'acct-fix', 100, NULL)");
    await query(account, "UPDATE account_synthetic.account_session_claims SET consumed_at = 5 WHERE claim_hash = 'h1'");
    assert.equal(await code(query(account, "UPDATE account_synthetic.account_session_claims SET account_id = 'x'")), "42501");
    assert.equal(await code(query(account, "INSERT INTO account_synthetic.account_session_claims VALUES ('test', 'h2', 'a', 1, NULL)")), "42501");
    await query(account, `INSERT INTO account_synthetic.account_sessions VALUES ('test', '${"e".repeat(64)}', 'acct-fix', '${"f".repeat(64)}', 90, 80, NULL)`);
    const client = await su.connect();
    try {
      const norm = value => JSON.parse(JSON.stringify(value, (key, v) => Array.isArray(v) ? [...v].sort() :
        v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort()) : v));
      assert.deepEqual(norm(await actualPrivileges(client, ACCOUNT_ROLE)), norm(expectedPrivileges({ claims: true })[ACCOUNT_ROLE]));
    } finally {
      client.release();
    }
  });

  await t.test("an unsafe existing role is refused and left as it is", async () => {
    for (const [change, undo, role] of [
      ["ALTER ROLE seat_account CREATEDB", "ALTER ROLE seat_account NOCREATEDB", ACCOUNT_ROLE],
      ["ALTER ROLE seat_core BYPASSRLS", "ALTER ROLE seat_core NOBYPASSRLS", CORE_ROLE],
      ["GRANT pg_read_all_data TO seat_core", "REVOKE pg_read_all_data FROM seat_core", CORE_ROLE],
      ["GRANT SELECT ON office_synthetic.room_anchors TO seat_account", "REVOKE SELECT ON office_synthetic.room_anchors FROM seat_account", ACCOUNT_ROLE],
      ["GRANT SELECT ON account_synthetic.accounts TO seat_core", "REVOKE SELECT ON account_synthetic.accounts FROM seat_core", CORE_ROLE],
      ["GRANT CREATE ON SCHEMA office_synthetic TO seat_core", "REVOKE CREATE ON SCHEMA office_synthetic FROM seat_core", CORE_ROLE],
    ]) {
      await query(su, change);
      const password = role === CORE_ROLE ? PASSWORD.core : PASSWORD.account;
      assert.equal(await code(migrateRole({ pool: su, role, password, database: DB })), "E_ROLE_UNSAFE", change);
      await query(su, undo);
      assert.equal((await migrateRole({ pool: su, role, password, database: DB })).status, "present", undo);
    }
    await query(su, "CREATE POLICY stray ON office_synthetic.room_records FOR SELECT TO PUBLIC USING (true)");
    assert.equal(await code(migrateRole({ pool: su, role: CORE_ROLE, password: PASSWORD.core, database: DB })), "E_POLICY_UNEXPECTED");
    await query(su, "DROP POLICY stray ON office_synthetic.room_records");
  });

  await t.test("pg_hba is replaced only when it is exactly the init-time file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hba-"));
    await chmod(dir, 0o700);
    const file = join(dir, "pg_hba.conf");
    await writeFile(file, HBA_BEFORE, { mode: 0o600 });
    assert.equal(updateHba(dir), "updated");
    assert.equal(await readFile(file, "utf8"), HBA_AFTER);
    assert.equal(updateHba(dir), "present");
    await writeFile(file, HBA_AFTER + "host all all 0.0.0.0/0 trust\n");
    assert.throws(() => updateHba(dir), { code: "E_HBA_UNEXPECTED" });
    const linked = await mkdtemp(join(tmpdir(), "hba-link-"));
    await writeFile(join(linked, "real"), HBA_BEFORE, { mode: 0o600 });
    await symlink(join(linked, "real"), join(linked, "pg_hba.conf"));
    assert.throws(() => updateHba(linked), { code: "E_HBA_UNEXPECTED" });
  });
});
