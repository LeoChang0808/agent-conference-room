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
import { ACCOUNT_ROLE, CORE_ROLE, HBA_AFTER, HBA_BEFORE, effectivePrivileges, expectedPrivileges, migrateRole, scramVerifier,
  updateHba } from "./db-roles.mjs";
import { createPgAccountRefreshStore } from "../../cloudflare-room/src/office-account-refresh-pg.mjs";
import { createAccountSessionRefresh } from "../../cloudflare-room/src/office-account-refresh.mjs";
import { createPgAccountLogoutStore } from "../../cloudflare-room/src/office-account-logout-pg.mjs";
import { createAccountLogout } from "../../cloudflare-room/src/office-account-logout.mjs";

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
    await query(su, "INSERT INTO account_synthetic.account_memberships VALUES ('test', 'office-acct-fix', 'acct-fix', 'owner', NULL)");
    await query(su, "INSERT INTO account_synthetic.account_room_projections VALUES ('test', 'office-acct-fix', 'room-acct-fix', 'W', 'open', 1, 1)");
    await query(su, "INSERT INTO account_synthetic.account_workspace_mappings VALUES ('test', 'office-acct-fix', 'room-acct-fix')");
    const result = await migrateRole({ pool: su, role: ACCOUNT_ROLE, password: PASSWORD.account, database: DB });
    assert.deepEqual(result, { role: ACCOUNT_ROLE, status: "created", functions: "none" });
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
    // Refresh and revoke: only the two session columns, only forward.
    const session = "token_hash = '" + "a".repeat(64) + "'";
    for (const sql of [`UPDATE account_synthetic.account_sessions SET idle_expires_at = 40 WHERE ${session}`,
      `UPDATE account_synthetic.account_sessions SET idle_expires_at = 101 WHERE ${session}`]) {
      assert.equal(await code(query(account, sql)), "42501", sql);
    }
    await query(account, `UPDATE account_synthetic.account_sessions SET idle_expires_at = 60 WHERE ${session}`);
    await query(account, `UPDATE account_synthetic.account_sessions SET revoked_at = 70 WHERE ${session}`);
    for (const sql of [`UPDATE account_synthetic.account_sessions SET revoked_at = NULL WHERE ${session}`,
      `UPDATE account_synthetic.account_sessions SET revoked_at = 90 WHERE ${session}`,
      `UPDATE account_synthetic.account_sessions SET idle_expires_at = 80 WHERE ${session}`]) {
      assert.equal(await code(query(account, sql)), "42501", "a revoked session stays as it is: " + sql);
    }
    assert.deepEqual((await query(su, "SELECT idle_expires_at::text, revoked_at::text FROM account_synthetic.account_sessions")).rows,
      [{ idle_expires_at: "60", revoked_at: "70" }]);
    // Lock-only: FOR SHARE works, any change is refused by the guard.
    await query(account, "SELECT 1 FROM account_synthetic.accounts FOR SHARE");
    for (const table of ["accounts", "account_memberships", "account_workspace_mappings", "account_room_projections"]) {
      assert.equal(await code(query(account, `UPDATE account_synthetic.${table} SET environment = environment`)), "42501", table);
    }
    // The superuser owner is unaffected by row-level security.
    assert.equal((await query(su, "SELECT count(*)::text AS n FROM office_synthetic.room_records")).rows[0].n, "14");
  });

  await t.test("the real refresh and logout stores work as seat_account, with their row locks", async () => {
    const token = "c".repeat(64), csrf = "d".repeat(64);
    await query(su, "INSERT INTO account_synthetic.account_sessions VALUES ('test', $1, 'acct-fix', $2, 5000, 1500, NULL)", [token, csrf]);
    const account = open(ACCOUNT_ROLE);
    const now = () => 1000;
    const refresh = createAccountSessionRefresh({ store: createPgAccountRefreshStore({ pool: account }), environment: "test", now, enabled: true });
    const result = await refresh.readWorkspaceAndRefresh({ tokenHash: token, accountId: "acct-fix", officeId: "office-acct-fix", roomId: "room-acct-fix" });
    assert.equal(result.status, "ok", JSON.stringify(result));
    const logout = createAccountLogout({ store: createPgAccountLogoutStore({ pool: account }), environment: "test", now, enabled: true });
    assert.equal((await logout.logout({ tokenHash: token, accountId: "acct-fix", csrfHash: csrf })).status, "logged_out");
    assert.equal((await logout.logout({ tokenHash: token, accountId: "acct-fix", csrfHash: csrf })).status, "unauthenticated");
    assert.equal((await query(su, "SELECT revoked_at::text AS r FROM account_synthetic.account_sessions WHERE token_hash = $1", [token])).rows[0].r, "1000");
  });

  await t.test("a same-name function is never granted without E's reviewed check saying current", async () => {
    const make = extra => query(su, `CREATE OR REPLACE FUNCTION account_synthetic.consume_owner_claim(p_environment text, p_office_id text,
      p_claim_hash text, p_token_hash text, p_csrf_hash text) RETURNS bigint LANGUAGE sql ${extra} AS 'SELECT 1::bigint'`);
    const migrate = loadCheck => migrateRole({ pool: su, role: ACCOUNT_ROLE, password: PASSWORD.account, database: DB,
      ...(loadCheck ? { loadCheck } : {}) });
    await make("SECURITY DEFINER SET search_path = pg_catalog, pg_temp");
    await query(su, "REVOKE ALL ON FUNCTION account_synthetic.consume_owner_claim(text, text, text, text, text) FROM PUBLIC");
    // No reviewed check available, or E's check says unexpected: refused, nothing granted.
    assert.equal(await code(migrate(async () => null)), "E_FUNCTION_UNSAFE", "no reviewed check");
    assert.equal(await code(migrate(async () => async () => "unexpected")), "E_FUNCTION_UNSAFE", "E's check says unexpected");
    // Even a check that says current is overruled when this module's own checks disagree.
    await query(su, "ALTER FUNCTION account_synthetic.consume_owner_claim(text, text, text, text, text) SET search_path = public, pg_temp");
    assert.equal(await code(migrate(async () => async () => "current")), "E_FUNCTION_UNSAFE", "search_path tampered");
    await query(su, "ALTER FUNCTION account_synthetic.consume_owner_claim(text, text, text, text, text) SET search_path = pg_catalog, pg_temp");
    await query(su, "CREATE FUNCTION account_synthetic.consume_owner_claim(p text) RETURNS bigint LANGUAGE sql SECURITY DEFINER AS 'SELECT 2::bigint'");
    assert.equal(await code(migrate(async () => async () => "current")), "E_FUNCTION_UNSAFE", "overload");
    await query(su, "DROP FUNCTION account_synthetic.consume_owner_claim(text)");
    const execute = async () => (await query(su, `SELECT pg_catalog.has_function_privilege('seat_account',
      'account_synthetic.consume_owner_claim(text, text, text, text, text)', 'EXECUTE')::text AS x`)).rows[0].x;
    assert.equal(await execute(), "false", "the dummy was never granted");
    await query(su, "DROP FUNCTION account_synthetic.consume_owner_claim(text, text, text, text, text)");
    assert.equal((await migrate()).functions, "none");
  });

  await t.test("the real package E function is granted only in its exact reviewed shape", async t2 => {
    const e = await import("../../cloudflare-room/src/office-account-owner-bootstrap.mjs").catch(() => null);
    if (typeof e?.consumeFunctionState !== "function" || typeof e?.migrateOwnerBootstrap !== "function") {
      t2.skip("package E's module with consumeFunctionState is not in this tree; verified on the combined tree");
      return;
    }
    const migrate = () => migrateRole({ pool: su, role: ACCOUNT_ROLE, password: PASSWORD.account, database: DB });
    const sig = "account_synthetic.consume_owner_claim(text, text, text, text, text)";
    await e.migrateOwnerBootstrap({ pool: su });
    assert.deepEqual(await migrate(), { role: ACCOUNT_ROLE, status: "present", functions: ["account_synthetic.consume_owner_claim(text,text,text,text,text)"] });
    assert.equal((await query(su, `SELECT pg_catalog.has_function_privilege('seat_account', '${sig}', 'EXECUTE')::text AS x`)).rows[0].x, "true");
    // Tampered search_path, then tampered body: refused, and the migration changes nothing.
    await query(su, `ALTER FUNCTION ${sig} SET search_path = public, pg_temp`);
    assert.equal(await code(migrate()), "E_FUNCTION_UNSAFE", "search_path");
    await query(su, `ALTER FUNCTION ${sig} SET search_path = pg_catalog, pg_temp`);
    assert.equal((await migrate()).status, "present");
    const { rows: [def] } = await query(su, `SELECT pg_catalog.pg_get_functiondef('${sig}'::regprocedure) AS d`);
    const tampered = def.d.replace(/\$function\$([\s\S]*)\$function\$/, (all, body) => "$function$" + body.replace(/BEGIN/, "BEGIN\n  PERFORM 1;") + "$function$");
    assert.notEqual(tampered, def.d);
    await query(su, tampered);
    assert.equal(await code(migrate()), "E_FUNCTION_UNSAFE", "body");
    await query(su, def.d);
    assert.equal((await migrate()).functions[0], "account_synthetic.consume_owner_claim(text,text,text,text,text)");
    // seat_account still has nothing on the claims table or INSERT on sessions.
    assert.equal(await code(query(open(ACCOUNT_ROLE), "SELECT 1 FROM account_synthetic.account_session_claims")), "42501");
  });

  await t.test("anything broader than the list, through PUBLIC or the role itself, fails closed and is left as it is", async () => {
    const both = async (expected, label) => {
      for (const [role, password] of [[CORE_ROLE, PASSWORD.core], [ACCOUNT_ROLE, PASSWORD.account]]) {
        assert.equal(await code(migrateRole({ pool: su, role, password, database: DB })), expected, `${label} (${role})`);
      }
    };
    const cases = [
      ["GRANT SELECT ON office_synthetic.room_anchors TO PUBLIC", "REVOKE SELECT ON office_synthetic.room_anchors FROM PUBLIC", "E_EFFECTIVE_PRIVILEGE", [ACCOUNT_ROLE]],
      ["GRANT SELECT (office_id) ON office_synthetic.room_anchors TO PUBLIC", "REVOKE SELECT (office_id) ON office_synthetic.room_anchors FROM PUBLIC", "E_EFFECTIVE_PRIVILEGE", [ACCOUNT_ROLE]],
      ["GRANT TRUNCATE ON office_synthetic.room_records TO PUBLIC", "REVOKE TRUNCATE ON office_synthetic.room_records FROM PUBLIC", "E_EFFECTIVE_PRIVILEGE", null],
      ["GRANT SELECT ON account_synthetic.account_sessions TO PUBLIC", "REVOKE SELECT ON account_synthetic.account_sessions FROM PUBLIC", "E_EFFECTIVE_PRIVILEGE", [CORE_ROLE]],
      ["GRANT USAGE ON SCHEMA account_synthetic TO PUBLIC", "REVOKE USAGE ON SCHEMA account_synthetic FROM PUBLIC", "E_EFFECTIVE_PRIVILEGE", [CORE_ROLE]],
      ["CREATE SEQUENCE office_synthetic.stray_seq; GRANT USAGE ON SEQUENCE office_synthetic.stray_seq TO PUBLIC", "DROP SEQUENCE office_synthetic.stray_seq", "E_EFFECTIVE_PRIVILEGE", null],
      ["CREATE FUNCTION office_synthetic.stray() RETURNS int LANGUAGE sql AS 'SELECT 1'", "DROP FUNCTION office_synthetic.stray()", "E_EFFECTIVE_PRIVILEGE", null],
      ["CREATE VIEW office_synthetic.stray_view AS SELECT * FROM office_synthetic.room_records; GRANT SELECT ON office_synthetic.stray_view TO PUBLIC",
        "DROP VIEW office_synthetic.stray_view", "E_EFFECTIVE_PRIVILEGE", null],
      ["GRANT SELECT ON account_synthetic.accounts TO seat_account WITH GRANT OPTION", "REVOKE GRANT OPTION FOR SELECT ON account_synthetic.accounts FROM seat_account", "E_GRANT_OPTION", [ACCOUNT_ROLE]],
      ["CREATE TABLE office_synthetic.stray_owned (a int); ALTER TABLE office_synthetic.stray_owned OWNER TO seat_core", "DROP TABLE office_synthetic.stray_owned", "E_OWNERSHIP", [CORE_ROLE]],
      ["ALTER POLICY seat_core_all ON office_synthetic.room_records TO PUBLIC", "ALTER POLICY seat_core_all ON office_synthetic.room_records TO seat_core", "E_POLICY_UNEXPECTED", null],
      ["ALTER POLICY seat_account_bound_projection ON office_synthetic.room_records USING (true)", null, "E_POLICY_UNEXPECTED", null],
      ["ALTER TABLE office_synthetic.room_records DISABLE ROW LEVEL SECURITY", "ALTER TABLE office_synthetic.room_records ENABLE ROW LEVEL SECURITY", "E_POLICY_UNEXPECTED", null],
    ];
    for (const [change, undo, expected, only] of cases) {
      for (const sql of change.split("; ")) await query(su, sql);
      if (only) {
        for (const role of only) {
          const password = role === CORE_ROLE ? PASSWORD.core : PASSWORD.account;
          assert.equal(await code(migrateRole({ pool: su, role, password, database: DB })), expected, change);
        }
      } else await both(expected, change);
      // Nothing was revoked or dropped by the migration: the change is still there.
      if (change.startsWith("GRANT SELECT ON office_synthetic.room_anchors TO PUBLIC")) {
        assert.equal((await query(open(ACCOUNT_ROLE), "SELECT count(*)::text AS n FROM office_synthetic.room_anchors")).rows[0].n, "2");
      }
      if (undo) for (const sql of undo.split("; ")) await query(su, sql);
      else {
        await query(su, "DROP POLICY seat_account_bound_projection ON office_synthetic.room_records");
      }
      for (const [role, password] of [[CORE_ROLE, PASSWORD.core], [ACCOUNT_ROLE, PASSWORD.account]]) {
        assert.equal((await migrateRole({ pool: su, role, password, database: DB })).status, "present", "after undo: " + change);
      }
    }
    const client = await su.connect();
    try {
      const norm = value => JSON.parse(JSON.stringify(value, (key, v) => Array.isArray(v) ? [...v].sort() :
        v && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort()) : v));
      const effective = await effectivePrivileges(client, ACCOUNT_ROLE);
      assert.deepEqual(norm({ tables: effective.tables, columns: effective.columns }), norm(expectedPrivileges()[ACCOUNT_ROLE]));
      // Only the hook function (present where package E's module is), nothing else executable.
      const last = await migrateRole({ pool: su, role: ACCOUNT_ROLE, password: PASSWORD.account, database: DB });
      assert.deepEqual(effective.functions, last.functions === "none" ? [] : last.functions);
    } finally {
      client.release();
    }
  });

  await t.test("an unsafe existing role is refused and left as it is", async () => {
    for (const [change, undo, role, expected] of [
      ["ALTER ROLE seat_account CREATEDB", "ALTER ROLE seat_account NOCREATEDB", ACCOUNT_ROLE, "E_ROLE_UNSAFE"],
      ["ALTER ROLE seat_core BYPASSRLS", "ALTER ROLE seat_core NOBYPASSRLS", CORE_ROLE, "E_ROLE_UNSAFE"],
      ["GRANT pg_read_all_data TO seat_core", "REVOKE pg_read_all_data FROM seat_core", CORE_ROLE, "E_ROLE_UNSAFE"],
      ["GRANT SELECT ON office_synthetic.room_anchors TO seat_account", "REVOKE SELECT ON office_synthetic.room_anchors FROM seat_account", ACCOUNT_ROLE, "E_EFFECTIVE_PRIVILEGE"],
      ["GRANT SELECT ON account_synthetic.accounts TO seat_core", "REVOKE SELECT ON account_synthetic.accounts FROM seat_core", CORE_ROLE, "E_EFFECTIVE_PRIVILEGE"],
      ["GRANT CREATE ON SCHEMA office_synthetic TO seat_core", "REVOKE CREATE ON SCHEMA office_synthetic FROM seat_core", CORE_ROLE, "E_EFFECTIVE_PRIVILEGE"],
    ]) {
      await query(su, change);
      const password = role === CORE_ROLE ? PASSWORD.core : PASSWORD.account;
      assert.equal(await code(migrateRole({ pool: su, role, password, database: DB })), expected, change);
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
