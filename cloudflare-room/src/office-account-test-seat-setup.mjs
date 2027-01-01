// Explicit operator steps for the real-seat Test owner board. Nothing calls these
// by itself: no server, runtime or Worker imports this module. Each step is one
// short transaction with its own timeouts, and none of them creates, changes or
// grants an account, membership, session, seat credential or room grant.
//
// 1. migrateTestSeatBoard: creates account_synthetic.account_test_seat_rooms
//    (schema/office-account-test-seat-board-postgres.sql) in the database that
//    already holds the Account tables and the room storage. A second run only
//    checks that the existing table still has the reviewed shape.
// 2. bindTestSeatRoom: binds one existing Account office to one real-seat Test
//    room that the P1 operator has already initialized. An office that is bound
//    to another room stays bound; changing it is a deliberate manual step.
// 3. checkTestSeatBinding: read only, no session, for startup health checks:
//    whether the server's configured office and room are the bound pair.

import { readFile } from "node:fs/promises";
import { TEST_SEAT_OFFICE, TEST_SEAT_ROOM } from "./office-account-test-seat-board.mjs";

const SCHEMA = new URL("../schema/office-account-test-seat-board-postgres.sql", import.meta.url);
const TABLE = "account_synthetic.account_test_seat_rooms";
// The reviewed shape: exactly these columns, the two name checks, the key and the office reference.
const COLUMNS = "account_office_id:text:C,environment:text:,office_id:text:C,room_id:text:C";
const LOCK = "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('ai-office:account_test_seat_rooms'))";

export class TestSeatSetupError extends Error {
  constructor(code) { super(code); this.name = "TestSeatSetupError"; this.code = code; }
}
const fail = code => { throw new TestSeatSetupError(code); };

function validPool(pool) {
  if (typeof pool?.connect !== "function") throw new TypeError("A PostgreSQL pool is required");
}
function validScope({ environment, accountOfficeId, officeId, roomId }) {
  if (environment !== "test" || typeof accountOfficeId !== "string" || accountOfficeId.length < 1 || accountOfficeId.length > 200 ||
      !accountOfficeId.isWellFormed() || accountOfficeId.includes("\0") ||
      typeof officeId !== "string" || !TEST_SEAT_OFFICE.test(officeId) || typeof roomId !== "string" || !TEST_SEAT_ROOM.test(roomId)) {
    throw new TypeError("The Test environment, an Account office and a real-seat Test office and room are required");
  }
}

async function transaction(pool, mode, work) {
  const client = await pool.connect();
  let broken = false;
  const lost = () => { broken = true; };
  client.on?.("error", lost);
  try {
    await client.query(`BEGIN ISOLATION LEVEL READ COMMITTED ${mode}`);
    await client.query("SET LOCAL statement_timeout = '5s'");
    await client.query("SET LOCAL lock_timeout = '5s'");
    const result = await work(client);
    await client.query(mode === "READ ONLY" ? "ROLLBACK" : "COMMIT");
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
    (SELECT string_agg(a.attname || ':' || pg_catalog.format_type(a.atttypid, NULL) || ':' || coalesce(c.collname, ''), ',' ORDER BY a.attname)
      FROM pg_catalog.pg_attribute a LEFT JOIN pg_catalog.pg_collation c ON c.oid = a.attcollation AND a.attcollation <>
        (SELECT t.typcollation FROM pg_catalog.pg_type t WHERE t.oid = a.atttypid)
      WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped) AS columns,
    (SELECT string_agg(pg_catalog.pg_get_constraintdef(oid), ' | ' ORDER BY contype, pg_catalog.pg_get_constraintdef(oid))
      FROM pg_catalog.pg_constraint WHERE conrelid = $1::regclass) AS constraints`, [TABLE]);
  return row;
}
const reviewed = ({ columns, constraints }) => columns === COLUMNS && typeof constraints === "string" &&
  constraints.includes("^office-test-[A-Za-z0-9][A-Za-z0-9._-]{0,115}$") &&
  constraints.includes("^room-test-[A-Za-z0-9][A-Za-z0-9._-]{0,117}$") &&
  constraints.includes("(environment = 'test'::text)") &&
  constraints.includes("PRIMARY KEY (environment, account_office_id)") &&
  constraints.includes("REFERENCES account_synthetic.account_offices(environment, office_id)") &&
  constraints.split(" | ").length === 5;

/** Creates the binding table once, or confirms the existing one. Returns { status: "created" | "present" }. */
export async function migrateTestSeatBoard({ pool } = {}) {
  validPool(pool);
  const statement = (await readFile(SCHEMA, "utf8")).replace(/^\s*--.*$/gm, "").trim();
  return transaction(pool, "READ WRITE", async client => {
    await client.query(LOCK);
    const { rows: [found] } = await client.query(`SELECT
      (pg_catalog.to_regclass('account_synthetic.account_offices') IS NOT NULL)::text AS accounts,
      (pg_catalog.to_regclass('office_synthetic.room_records') IS NOT NULL)::text AS rooms,
      (pg_catalog.to_regclass('${TABLE}') IS NOT NULL)::text AS bindings`);
    // The owner read joins the three in one statement, so they must share this database.
    if (found.accounts !== "true" || found.rooms !== "true") fail("E_PREREQUISITE");
    if (found.bindings === "true") {
      if (!reviewed(await shape(client))) fail("E_UNEXPECTED_SHAPE");
      return { status: "present" };
    }
    await client.query(statement);
    if (!reviewed(await shape(client))) fail("E_UNEXPECTED_SHAPE");
    return { status: "created" };
  });
}

/**
 * Binds one existing Account office to one initialized real-seat Test room.
 * Returns { status: "bound" | "present" }. It never rebinds and grants nothing.
 */
export async function bindTestSeatRoom({ pool, environment, accountOfficeId, officeId, roomId } = {}) {
  validPool(pool);
  validScope({ environment, accountOfficeId, officeId, roomId });
  return transaction(pool, "READ WRITE", async client => {
    await client.query(LOCK);
    const { rows: [state] } = await client.query(`SELECT
      (EXISTS (SELECT 1 FROM account_synthetic.account_offices WHERE environment = $1 AND office_id = $2))::text AS office,
      (EXISTS (SELECT 1 FROM office_synthetic.room_records WHERE environment = $1 AND office_id = $3 AND room_id = $4
        AND record = 'seat-generation'))::text AS room,
      (SELECT office_id || ' ' || room_id FROM ${TABLE} WHERE environment = $1 AND account_office_id = $2) AS bound`,
    [environment, accountOfficeId, officeId, roomId]);
    if (state.office !== "true") fail("E_NO_ACCOUNT_OFFICE");
    if (state.bound !== null) {
      if (state.bound === officeId + " " + roomId) return { status: "present" };
      fail("E_BOUND_ELSEWHERE");
    }
    // Only a room the P1 operator initialized (its seat generation exists) can be bound.
    if (state.room !== "true") fail("E_NO_REAL_SEAT_ROOM");
    await client.query(`INSERT INTO ${TABLE} (environment, account_office_id, office_id, room_id) VALUES ($1, $2, $3, $4)`,
      [environment, accountOfficeId, officeId, roomId]);
    return { status: "bound" };
  });
}

/** Read only and session free: { bound: true } only when this exact office and room are the bound pair. */
export async function checkTestSeatBinding({ pool, environment, accountOfficeId, officeId, roomId } = {}) {
  validPool(pool);
  validScope({ environment, accountOfficeId, officeId, roomId });
  return transaction(pool, "READ ONLY", async client => {
    const { rows } = await client.query(`SELECT 1 FROM ${TABLE}
      WHERE environment = $1 AND account_office_id = $2 AND office_id = $3 AND room_id = $4`,
    [environment, accountOfficeId, officeId, roomId]);
    return { bound: rows.length === 1 };
  });
}
