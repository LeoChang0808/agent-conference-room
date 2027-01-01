// Dot's leadership triage of the owner's task requests (N3). Default off: nothing
// imports this except an explicit core wiring, and every call refuses unless it
// was built with enabled: true.
//
// Dot reads the pending requests of its own real-seat room and decides one:
// decline it (with a short reason for Dot's own records), or accept it and
// create 1 to 3 real room tasks. Everything for one call runs in ONE PostgreSQL
// transaction on one connection, under the room's own lock:
//
//   1. the existing seat gate's own checks, unchanged: the external checkpoint
//      fence, Dot's credential (not revoked, not expired, still the seat's active
//      one at its current epoch) and its grant;
//   2. the reviewed decide function: the request must be in exactly this room and
//      its Account office bound to exactly this room; a decision already made
//      answers again only for the same plan, anything else is a conflict;
//   3. for an accept, each task through the gate's own write path as Dot
//      (task.created, event ID "tr-created", task ID tr-<requestId>-<n>), so the
//      task model's grant check, role rules, audit, inbox and outbox apply as for
//      any task Dot creates.
//
// Then one COMMIT. If anything fails, nothing of the call remains: no decision
// without its tasks and no task without its decision. The owner is never the
// actor; no provider is called and no grant or seat is issued here.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRoomStoragePort } from "./office-room-storage-port.mjs";
import { createSeatCredentialTaskGate } from "./office-room-seat-credential.mjs";
import { OfficeAuthError } from "./office-auth-fixture.mjs";
import { TEST_SEAT_OFFICE, TEST_SEAT_ROOM } from "./office-account-test-seat-board.mjs";
import { scopeId } from "./office-account-read.mjs";

const SCHEMA = new URL("../schema/office-account-task-request-triage-postgres.sql", import.meta.url);
const TABLE = "account_synthetic.account_task_request_decisions";
const REQUESTS = "account_synthetic.account_task_requests";
const MIGRATION_LOCK = "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('ai-office:task-request-triage-migration'))";
const DB_NOW = "(pg_catalog.floor(pg_catalog.date_part('epoch', pg_catalog.clock_timestamp()) * 1000))::bigint";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const TRIAGE_LIMITS = Object.freeze({ tasks: 3, acceptance: 8, reason: 400, list: 20 });
export const CREATED_EVENT = "tr-created";
export const taskIdOf = (requestId, n) => `tr-${requestId}-${n}`;

// ---- The reviewed functions ------------------------------------------------------------------

const UUID_SQL = "'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'";
const ROOM_ARGS_CHECK = `p_environment IS DISTINCT FROM 'test' OR p_office_id IS NULL OR p_room_id IS NULL
     OR p_office_id !~ '^office-test-[A-Za-z0-9][A-Za-z0-9._-]{0,115}$' OR p_room_id !~ '^room-test-[A-Za-z0-9][A-Za-z0-9._-]{0,117}$'`;
// A request of this room whose Account office is bound to exactly this room.
const BOUND = `JOIN account_synthetic.account_test_seat_rooms t ON t.environment = r.environment
      AND t.account_office_id = r.account_office_id AND t.office_id = r.office_id AND t.room_id = r.room_id`;

// Core only: the pending requests of the caller's room, oldest first, at most 21. No owner identity.
const LIST_BODY = `
BEGIN
  IF ${ROOM_ARGS_CHECK} THEN
    RETURN NULL;
  END IF;
  RETURN (SELECT COALESCE(pg_catalog.json_agg(pg_catalog.json_build_object('requestId', x.request_id, 'title', x.title,
      'description', x.description, 'createdAt', x.created_at) ORDER BY x.created_at, x.request_id), '[]'::json)::text
    FROM (SELECT r.request_id, r.title, r.description, r.created_at
      FROM account_synthetic.account_task_requests r
      ${BOUND}
      WHERE r.environment = p_environment AND r.office_id = p_office_id AND r.room_id = p_room_id AND r.status = 'pending'
        AND NOT EXISTS (SELECT 1 FROM account_synthetic.account_task_request_decisions d
          WHERE d.environment = r.environment AND d.request_id = r.request_id)
      ORDER BY r.created_at, r.request_id LIMIT 21) x);
END
`;

// Core only: one decision per request, in the caller's transaction. The request row is held FOR UPDATE.
const DECIDE_BODY = `
DECLARE
  v_now bigint;
  v_found record;
  v_expected text[];
BEGIN
  IF ${ROOM_ARGS_CHECK}
     OR p_request_id IS NULL OR p_request_id !~ ${UUID_SQL} OR p_decision IS NULL OR p_decision NOT IN ('accepted', 'declined')
     OR p_plan_hash IS NULL OR p_plan_hash !~ '^[0-9a-f]{64}$' OR p_task_ids IS NULL OR p_reason IS NULL
     OR pg_catalog.array_position(p_task_ids, NULL) IS NOT NULL THEN
    RETURN NULL;
  END IF;
  IF p_decision = 'accepted' THEN
    IF pg_catalog.cardinality(p_task_ids) NOT BETWEEN 1 AND 3 OR p_reason <> '' THEN
      RETURN NULL;
    END IF;
    SELECT pg_catalog.array_agg('tr-' || p_request_id || '-' || g ORDER BY g) INTO v_expected
      FROM pg_catalog.generate_series(1, pg_catalog.cardinality(p_task_ids)) g;
    IF p_task_ids IS DISTINCT FROM v_expected THEN
      RETURN NULL;
    END IF;
  ELSIF pg_catalog.cardinality(p_task_ids) <> 0 OR pg_catalog.char_length(p_reason) NOT BETWEEN 1 AND 400 THEN
    RETURN NULL;
  END IF;
  PERFORM 1 FROM account_synthetic.account_task_requests r
    ${BOUND}
    WHERE r.environment = p_environment AND r.request_id = p_request_id::uuid AND r.office_id = p_office_id AND r.room_id = p_room_id
    FOR UPDATE OF r;
  IF NOT FOUND THEN
    RETURN '{"outcome":"not_found"}';
  END IF;
  SELECT d.decision, d.plan_hash, d.task_ids, d.decided_at INTO v_found
    FROM account_synthetic.account_task_request_decisions d
    WHERE d.environment = p_environment AND d.request_id = p_request_id::uuid;
  IF FOUND THEN
    IF v_found.decision = p_decision AND v_found.plan_hash = p_plan_hash THEN
      RETURN pg_catalog.json_build_object('outcome', 'replayed', 'status', v_found.decision, 'taskIds', v_found.task_ids,
        'decidedAt', v_found.decided_at)::text;
    END IF;
    RETURN '{"outcome":"conflict"}';
  END IF;
  v_now := ${DB_NOW};
  INSERT INTO account_synthetic.account_task_request_decisions (environment, request_id, decision, plan_hash, task_ids, reason,
      decided_by, decided_at)
    VALUES (p_environment, p_request_id::uuid, p_decision, p_plan_hash, p_task_ids, p_reason, 'dot', v_now);
  RETURN pg_catalog.json_build_object('outcome', 'decided', 'status', p_decision, 'taskIds', p_task_ids, 'decidedAt', v_now)::text;
END
`;

// Account only: the decisions on this owner's requests in this room, with the same owner checks as N1's list.
const OWNER_BODY = `
DECLARE
  v_now bigint;
  v_account text;
BEGIN
  IF ${ROOM_ARGS_CHECK} OR p_account_office_id IS NULL OR p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;
  v_now := ${DB_NOW};
  SELECT s.account_id INTO v_account
    FROM account_synthetic.account_sessions s
    JOIN account_synthetic.accounts a ON a.environment = s.environment AND a.account_id = s.account_id
    JOIN account_synthetic.account_memberships m ON m.environment = s.environment AND m.account_id = s.account_id
    JOIN account_synthetic.account_test_seat_rooms t ON t.environment = m.environment AND t.account_office_id = m.office_id
    WHERE s.environment = p_environment AND s.token_hash = p_token_hash
      AND s.revoked_at IS NULL AND s.expires_at > v_now AND s.idle_expires_at > v_now AND a.revoked_at IS NULL
      AND m.office_id = p_account_office_id AND m.role = 'owner' AND m.revoked_at IS NULL
      AND t.office_id = p_office_id AND t.room_id = p_room_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  -- Only the decisions on the 21 requests the owner's list reads (the 20 shown and one to tell there are more).
  RETURN (SELECT COALESCE(pg_catalog.json_agg(pg_catalog.json_build_object('requestId', d.request_id, 'status', d.decision,
      'taskIds', d.task_ids, 'decidedAt', d.decided_at) ORDER BY r.created_at DESC, r.request_id), '[]'::json)::text
    FROM (SELECT x.request_id, x.created_at FROM account_synthetic.account_task_requests x
      WHERE x.environment = p_environment AND x.account_office_id = p_account_office_id AND x.account_id = v_account
        AND x.office_id = p_office_id AND x.room_id = p_room_id
      ORDER BY x.created_at DESC, x.request_id LIMIT 21) r
    JOIN account_synthetic.account_task_request_decisions d ON d.environment = p_environment AND d.request_id = r.request_id);
END
`;

// The owner read as first reviewed (5f226c9), which returned every decision in the room. The migration replaces
// exactly this body, and no other, with the bounded one; until then the function reads as "previous".
const PREVIOUS_OWNER_BODY = OWNER_BODY.replace(`  -- Only the decisions on the 21 requests the owner's list reads (the 20 shown and one to tell there are more).
  RETURN (SELECT COALESCE(pg_catalog.json_agg(pg_catalog.json_build_object('requestId', d.request_id, 'status', d.decision,
      'taskIds', d.task_ids, 'decidedAt', d.decided_at) ORDER BY r.created_at DESC, r.request_id), '[]'::json)::text
    FROM (SELECT x.request_id, x.created_at FROM account_synthetic.account_task_requests x
      WHERE x.environment = p_environment AND x.account_office_id = p_account_office_id AND x.account_id = v_account
        AND x.office_id = p_office_id AND x.room_id = p_room_id
      ORDER BY x.created_at DESC, x.request_id LIMIT 21) r
    JOIN account_synthetic.account_task_request_decisions d ON d.environment = p_environment AND d.request_id = r.request_id);`, `  RETURN (SELECT COALESCE(pg_catalog.json_agg(pg_catalog.json_build_object('requestId', d.request_id, 'status', d.decision,
      'taskIds', d.task_ids, 'decidedAt', d.decided_at) ORDER BY d.decided_at DESC, d.request_id), '[]'::json)::text
    FROM account_synthetic.account_task_request_decisions d
    JOIN account_synthetic.account_task_requests r ON r.environment = d.environment AND r.request_id = d.request_id
    WHERE d.environment = p_environment AND r.account_office_id = p_account_office_id AND r.account_id = v_account
      AND r.office_id = p_office_id AND r.room_id = p_room_id);`);
const FUNCTIONS = Object.freeze({
  list: { name: "triage_list_task_requests", args: "p_environment text, p_office_id text, p_room_id text",
    types: "(text, text, text)", body: LIST_BODY, returns: "text" },
  decide: { name: "triage_decide_task_request", args: "p_environment text, p_office_id text, p_room_id text, p_request_id text, " +
    "p_decision text, p_plan_hash text, p_task_ids text[], p_reason text",
  types: "(text, text, text, text, text, text, text[], text)", body: DECIDE_BODY, returns: "text" },
  owner: { name: "read_task_request_decisions", args: "p_environment text, p_account_office_id text, p_office_id text, p_room_id text, " +
    "p_token_hash text", types: "(text, text, text, text, text)", body: OWNER_BODY, previous: PREVIOUS_OWNER_BODY, returns: "text" },
});
export const TRIAGE_SIGNATURES = Object.freeze({
  list: "account_synthetic.triage_list_task_requests(text,text,text)",
  decide: "account_synthetic.triage_decide_task_request(text,text,text,text,text,text,text[],text)",
  owner: "account_synthetic.read_task_request_decisions(text,text,text,text,text)",
});
const ddl = fn => `CREATE FUNCTION account_synthetic.${fn.name}(${fn.args}) RETURNS ${fn.returns} LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp AS $triage$${fn.body}$triage$`;

const COLUMNS = "decided_at:bigint::t,decided_by:text::t,decision:text::t,environment:text::t,plan_hash:text::t,reason:text::t," +
  "request_id:uuid::t,task_ids:text[]::t";
const REVIEWED_CONSTRAINTS = [
  "account_task_request_decisions_decided_at_check c CHECK ((decided_at > 0))",
  "account_task_request_decisions_decided_by_check c CHECK ((decided_by = 'dot'::text))",
  "account_task_request_decisions_decision_check c CHECK ((decision = ANY (ARRAY['accepted'::text, 'declined'::text])))",
  "account_task_request_decisions_environment_check c CHECK ((environment = 'test'::text))",
  "account_task_request_decisions_environment_request_id_fkey f FOREIGN KEY (environment, request_id) " +
    "REFERENCES account_synthetic.account_task_requests(environment, request_id)",
  "account_task_request_decisions_pkey p PRIMARY KEY (environment, request_id)",
  "account_task_request_decisions_plan_hash_check c CHECK ((plan_hash ~ '^[0-9a-f]{64}$'::text))",
  "account_task_request_decisions_shape c CHECK ((((decision = 'accepted'::text) AND ((cardinality(task_ids) >= 1) AND " +
    "(cardinality(task_ids) <= 3)) AND (reason = ''::text)) OR ((decision = 'declined'::text) AND (cardinality(task_ids) = 0) AND " +
    "((char_length(reason) >= 1) AND (char_length(reason) <= 400)))))",
].sort().join("\n");
const REVIEWED_INDEXES = "CREATE UNIQUE INDEX account_task_request_decisions_pkey ON account_synthetic.account_task_request_decisions " +
  "USING btree (environment, request_id)";

export class TriageError extends Error {
  constructor(code, status = 400) { super(code); this.name = "TriageError"; this.code = code; this.status = status; }
}
const fail = (code, status) => { throw new TriageError(code, status); };
function validPool(pool) {
  if (typeof pool?.connect !== "function") throw new TypeError("A PostgreSQL pool is required");
}

async function ownTransaction(pool, work, readOnly = false) {
  const client = await pool.connect();
  let broken = false;
  const lost = () => { broken = true; };
  client.on?.("error", lost);
  try {
    await client.query(`BEGIN ISOLATION LEVEL READ COMMITTED ${readOnly ? "READ ONLY" : "READ WRITE"}`);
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

async function tableShape(client) {
  const { rows: [row] } = await client.query(`SELECT
    (SELECT string_agg(a.attname || ':' || pg_catalog.format_type(a.atttypid, NULL) || ':' || coalesce(c.collname, '') || ':' ||
        CASE WHEN a.attnotnull THEN 't' ELSE 'f' END, ',' ORDER BY a.attname)
      FROM pg_catalog.pg_attribute a LEFT JOIN pg_catalog.pg_collation c ON c.oid = a.attcollation AND a.attcollation <>
        (SELECT t.typcollation FROM pg_catalog.pg_type t WHERE t.oid = a.atttypid)
      WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped) AS columns,
    (SELECT string_agg(conname::text || ' ' || contype::text || ' ' || pg_catalog.pg_get_constraintdef(oid), E'\\n' ORDER BY conname)
      FROM pg_catalog.pg_constraint WHERE conrelid = $1::regclass) AS constraints,
    (SELECT string_agg(pg_catalog.pg_get_indexdef(i.indexrelid), E'\\n' ORDER BY pg_catalog.pg_get_indexdef(i.indexrelid))
      FROM pg_catalog.pg_index i WHERE i.indrelid = $1::regclass) AS indexes`, [TABLE]);
  return row.columns === COLUMNS && typeof row.constraints === "string" &&
    row.constraints.split("\n").sort().join("\n") === REVIEWED_CONSTRAINTS && row.indexes === REVIEWED_INDEXES;
}

/** One function exactly as reviewed (the same rules as N1's): "current", "absent" or "unexpected". Reads the catalog only. */
async function functionShape(client, fn) {
  const { rows } = await client.query(`SELECT p.prosrc, p.prosecdef::text AS definer, p.provolatile::text AS volatile,
      pg_catalog.array_to_string(p.proconfig, '|') AS config, pg_catalog.format_type(p.prorettype, NULL) AS returns,
      pg_catalog.pg_get_function_identity_arguments(p.oid) AS args, l.lanname,
      (p.proowner = c.relowner)::text AS same_owner,
      pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE')::text AS public_execute
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_catalog.pg_language l ON l.oid = p.prolang
    CROSS JOIN (SELECT relowner FROM pg_catalog.pg_class WHERE oid = '${TABLE}'::regclass) c
    WHERE n.nspname = 'account_synthetic' AND p.proname = $1`, [fn.name]);
  if (rows.length === 0) return "absent";
  const [row] = rows;
  const reviewed = rows.length === 1 && row.definer === "true" && row.volatile === "v" &&
    row.config === "search_path=pg_catalog, pg_temp" && row.returns === fn.returns && row.lanname === "plpgsql" &&
    row.args === fn.args && row.same_owner === "true" && row.public_execute === "false";
  if (reviewed && row.prosrc === fn.body) return "current";
  return reviewed && fn.previous !== undefined && row.prosrc === fn.previous ? "previous" : "unexpected";
}
const tableExists = async client =>
  (await client.query(`SELECT (pg_catalog.to_regclass('${TABLE}') IS NOT NULL)::text AS present`)).rows[0]?.present === "true";
const stateOf = fn => async client => {
  if (typeof client?.query !== "function") throw new TypeError("A PostgreSQL client is required");
  return await tableExists(client) ? functionShape(client, fn) : "absent";
};
/** Checks only (the DB-role hooks). */
export const triageListFunctionState = stateOf(FUNCTIONS.list);
export const triageDecideFunctionState = stateOf(FUNCTIONS.decide);
export const ownerDecisionsFunctionState = stateOf(FUNCTIONS.owner);

/** All three in one READ ONLY transaction: { state: "current" } only when every one is current. */
export async function checkTriageFunctions({ pool } = {}) {
  validPool(pool);
  return ownTransaction(pool, async client => {
    const states = [];
    for (const fn of Object.values(FUNCTIONS)) states.push(await stateOf(fn)(client));
    return { state: states.every(s => s === "current") ? "current" : states.includes("unexpected") ? "unexpected" : "absent" };
  }, true);
}

/** Creates the decisions table and the three functions once, or confirms them exactly. Run as the operator after N1's migration. */
export async function migrateTaskRequestTriage({ pool } = {}) {
  validPool(pool);
  const statements = (await readFile(SCHEMA, "utf8")).replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean);
  return ownTransaction(pool, async client => {
    await client.query(MIGRATION_LOCK);
    const { rows: [found] } = await client.query(`SELECT (pg_catalog.to_regclass('${REQUESTS}') IS NOT NULL)::text AS requests,
      (pg_catalog.to_regclass('${TABLE}') IS NOT NULL)::text AS decisions`);
    if (found.requests !== "true") fail("E_PREREQUISITE");
    let created = false;
    if (found.decisions !== "true") {
      for (const sql of statements) await client.query(sql);
      created = true;
    }
    if (!await tableShape(client)) fail("E_UNEXPECTED_SHAPE");
    for (const fn of Object.values(FUNCTIONS)) {
      const state = await functionShape(client, fn);
      if (state === "unexpected") fail("E_UNEXPECTED_SHAPE");
      if (state === "absent") {
        await client.query(ddl(fn));
        await client.query(`REVOKE ALL ON FUNCTION account_synthetic.${fn.name}${fn.types} FROM PUBLIC`);
        created = true;
      }
      // The one reviewed upgrade: the exact previous body is replaced in place, keeping its owner and grants.
      if (state === "previous") {
        await client.query(ddl(fn).replace(/^CREATE FUNCTION /, "CREATE OR REPLACE FUNCTION "));
        created = true;
      }
      if (await functionShape(client, fn) !== "current") fail("E_UNEXPECTED_SHAPE");
    }
    return { status: created ? "created" : "present" };
  });
}

// ---- Input ---------------------------------------------------------------------------------------

const exactKeys = (value, keys) => value !== null && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const text = (value, max) => typeof value === "string" && value.length >= 1 && value.length <= max && value.isWellFormed() &&
  !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(value);
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Dot's decision, exactly: { requestId, decision: "accept", tasks: [1-3 x { assignee, title, acceptance }] }
 * or { requestId, decision: "decline", reason }. Returns { requestId, decision, tasks, reason, planHash } or null.
 */
export function triageDecision(value, { maxTextLength }) {
  if (value === null || typeof value !== "object" || Array.isArray(value) || typeof value.requestId !== "string" ||
      !UUID.test(value.requestId)) return null;
  let plan;
  if (value.decision === "accept" && exactKeys(value, ["requestId", "decision", "tasks"])) {
    const { tasks } = value;
    if (!Array.isArray(tasks) || tasks.length < 1 || tasks.length > TRIAGE_LIMITS.tasks) return null;
    for (const task of tasks) {
      if (!exactKeys(task, ["assignee", "title", "acceptance"]) || !["claude", "grok"].includes(task.assignee) ||
          !text(task.title, maxTextLength) || !Array.isArray(task.acceptance) || task.acceptance.length < 1 ||
          task.acceptance.length > TRIAGE_LIMITS.acceptance) return null;
      const ids = new Set();
      for (const item of task.acceptance) {
        if (!exactKeys(item, ["id", "check", "evidence"]) || typeof item.id !== "string" || !ID.test(item.id) || ids.has(item.id) ||
            !text(item.check, maxTextLength) || !text(item.evidence, maxTextLength)) return null;
        ids.add(item.id);
      }
    }
    plan = { decision: "accepted", tasks: tasks.map(({ assignee, title, acceptance }) => ({ assignee, title,
      acceptance: acceptance.map(({ id, check, evidence }) => ({ id, check, evidence })) })), reason: "" };
  } else if (value.decision === "decline" && exactKeys(value, ["requestId", "decision", "reason"]) &&
      text(value.reason, TRIAGE_LIMITS.reason)) {
    plan = { decision: "declined", tasks: [], reason: value.reason };
  } else {
    return null;
  }
  const planHash = createHash("sha256").update(JSON.stringify(plan), "utf8").digest("hex");
  return { requestId: value.requestId, ...plan, planHash };
}

// ---- One transaction for gate, decision and tasks ------------------------------------------------

const ANCHOR = `INSERT INTO office_synthetic.room_anchors (environment, office_id, room_id)
  VALUES ($1, $2, $3) ON CONFLICT (environment, office_id, room_id) DO NOTHING`;
const LOCK = `SELECT 1 AS locked FROM office_synthetic.room_anchors
  WHERE environment = $1 AND office_id = $2 AND room_id = $3 FOR UPDATE`;
const GET = `SELECT value::text AS value FROM office_synthetic.room_records
  WHERE environment = $1 AND office_id = $2 AND room_id = $3 AND record = $4`;
const PUT = `INSERT INTO office_synthetic.room_records (environment, office_id, room_id, record, value)
  VALUES ($1, $2, $3, $4, $5::json)
  ON CONFLICT (environment, office_id, room_id, record) DO UPDATE SET value = EXCLUDED.value`;
const SETUP = ["BEGIN ISOLATION LEVEL READ COMMITTED", "SET LOCAL synchronous_commit = on", "SET LOCAL lock_timeout = '5s'",
  "SET LOCAL statement_timeout = '5s'", "SET LOCAL idle_in_transaction_session_timeout = '10s'"];

/**
 * Runs work({ query, openStore }) in one room transaction: the same setup and room lock as the PostgreSQL room
 * storage, then every room store the work opens joins this same transaction (it never begins or commits itself).
 */
export async function inRoomTransaction(pool, room, work) {
  const client = await pool.connect();
  let destroy = false;
  const lost = () => { destroy = true; };
  client.on?.("error", lost);
  const place = [room.environment, room.officeId, room.roomId];
  const prefix = `office:v2:${place.join(":")}:`;
  let tail = Promise.resolve();
  const query = (sql, values) => {
    const next = tail.then(() => client.query(sql, values));
    tail = next.catch(() => {});
    return next;
  };
  const joined = {
    async transaction(body) {
      const recordOf = key => {
        if (!key.startsWith(prefix)) throw new TypeError("Key outside the room partition");
        return key.slice(prefix.length);
      };
      return body({
        async get(key) {
          const { rows } = await query(GET, [...place, recordOf(key)]);
          return rows.length === 0 ? undefined : JSON.parse(rows[0].value);
        },
        async put(key, value) {
          const written = await query(PUT, [...place, recordOf(key), JSON.stringify(value)]);
          if (written.rowCount !== 1) throw Object.assign(new Error("E_ROOM_WRITE"), { code: "E_ROOM_WRITE" });
        },
      });
    },
  };
  const openStore = scope => {
    if (scope.environment !== room.environment || scope.officeId !== room.officeId || scope.roomId !== room.roomId) {
      throw new TypeError("Only this room's store joins the transaction");
    }
    return createRoomStoragePort({ storage: joined, ...scope });
  };
  try {
    let result;
    try {
      for (const statement of SETUP) await client.query(statement);
      await client.query(ANCHOR, place);
      if ((await client.query(LOCK, place)).rows.length !== 1) throw Object.assign(new Error("E_ROOM_LOCK"), { code: "E_ROOM_LOCK" });
      result = await work({ query, openStore });
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { destroy = true; }
      throw error;
    }
    let committed;
    try {
      committed = await client.query("COMMIT");
    } catch (error) {
      destroy = true;
      throw Object.assign(new Error("E_COMMIT_UNKNOWN", { cause: error }), { code: "E_COMMIT_UNKNOWN" });
    }
    if (committed.command !== "COMMIT") throw Object.assign(new Error("E_NOT_COMMITTED"), { code: "E_NOT_COMMITTED" });
    return result;
  } finally {
    const discard = destroy;
    try { client.release(discard); } finally { if (!discard) client.off?.("error", lost); }
  }
}

const iso = ms => Number.isSafeInteger(ms) && ms > 0 ? new Date(ms).toISOString() : null;

/**
 * Dot's triage for one real-seat Test room, on the core's pool. `gate` holds the seat gate's own options (limits,
 * requestsPerMinute, cursorTtlMs, checkpoint); the gate itself is built per call over the joined store.
 * `faults` is a test seam: afterTask(n) may throw to simulate a crash after the n-th task write.
 */
export function createTaskRequestTriage({ pool, environment, officeId, roomId, now, gate, enabled = false, faults, meetingMode = false } = {}) {
  validPool(pool);
  // N7-C2: with meeting mode on, tasks come only from a decided meeting (office-room-meeting-dispatch.mjs). A new
  // accept here is refused and rolled back; a decline and an exact replay of an earlier accept still answer.
  if (typeof meetingMode !== "boolean") throw new TypeError("Meeting mode must be explicit");
  if (enabled !== true || environment !== "test" || typeof officeId !== "string" || !TEST_SEAT_OFFICE.test(officeId) ||
      typeof roomId !== "string" || !TEST_SEAT_ROOM.test(roomId) || typeof now !== "function" || typeof gate?.checkpoint?.read !== "function" ||
      typeof gate.limits?.maxTextLength !== "number") {
    throw new TypeError("An enabled triage for one real-seat Test room, its clock and its gate options are required");
  }
  const room = Object.freeze({ environment, officeId, roomId });
  const gateFor = openStore => createSeatCredentialTaskGate({ openStore, environment, officeId, roomId, now, limits: gate.limits,
    requestsPerMinute: gate.requestsPerMinute, cursorTtlMs: gate.cursorTtlMs, enabled: true, profile: "test-seat",
    checkpoint: gate.checkpoint });
  /** Dot only, judged by the gate inside this transaction: checkpoint, credential, epoch, revocation, grant. */
  async function dot(seatGate, bearer, scope) {
    const who = await seatGate.inspect(bearer);
    if (who.seat !== "dot") throw new OfficeAuthError("E_FORBIDDEN", 403);
    if (!who.scopes.includes(scope)) throw new OfficeAuthError("E_FORBIDDEN", 403);
    return who;
  }

  return Object.freeze({
    scope: room,
    /** The pending requests of this room, oldest first (at most 20; truncated if more). */
    async list(bearer) {
      return inRoomTransaction(pool, room, async ({ query, openStore }) => {
        const seatGate = gateFor(openStore);
        await dot(seatGate, bearer, "office.task:read");
        const { rows: [row] } = await query(`SELECT account_synthetic.${FUNCTIONS.list.name}($1, $2, $3) AS result`,
          [environment, officeId, roomId]);
        // Judged again after any wait on locks, expiry included; a refusal here returns nothing.
        await dot(seatGate, bearer, "office.task:read");
        const rows = JSON.parse(row?.result ?? "null");
        if (!Array.isArray(rows)) fail("E_UNEXPECTED_RESULT", 503);
        return { requests: rows.slice(0, TRIAGE_LIMITS.list).map(entry => {
          if (!UUID.test(entry?.requestId ?? "") || typeof entry.title !== "string" || typeof entry.description !== "string" ||
              iso(entry.createdAt) === null) fail("E_UNEXPECTED_RESULT", 503);
          return { requestId: entry.requestId, title: entry.title, description: entry.description, createdAt: iso(entry.createdAt) };
        }), truncated: rows.length > TRIAGE_LIMITS.list };
      });
    },
    /**
     * One decision. { status: "accepted" | "declined", requestId, taskIds, decidedAt, replayed } or a TriageError:
     * E_INVALID_REQUEST 400, E_REQUEST_NOT_FOUND 404, E_DECISION_CONFLICT 409; gate and task-model errors pass through.
     */
    async decide(bearer, input) {
      // The gate's own bearer format check comes first, then the body.
      const plan = triageDecision(input, gate.limits);
      return inRoomTransaction(pool, room, async ({ query, openStore }) => {
        const seatGate = gateFor(openStore);
        await dot(seatGate, bearer, "office.task:write");
        if (!plan) fail("E_INVALID_REQUEST", 400);
        const taskIds = plan.tasks.map((_, i) => taskIdOf(plan.requestId, i + 1));
        const { rows: [row] } = await query(`SELECT account_synthetic.${FUNCTIONS.decide.name}($1, $2, $3, $4, $5, $6, $7::text[], $8) AS result`,
          [environment, officeId, roomId, plan.requestId, plan.decision, plan.planHash, `{${taskIds.join(",")}}`, plan.reason]);
        const outcome = JSON.parse(row?.result ?? "null");
        // The request row lock may have waited: Dot is judged again, expiry included, before any answer (decline,
        // replay, not found, conflict); a refusal rolls the decision back.
        await dot(seatGate, bearer, "office.task:write");
        if (outcome?.outcome === "not_found") fail("E_REQUEST_NOT_FOUND", 404);
        if (outcome?.outcome === "conflict") fail("E_DECISION_CONFLICT", 409);
        if (outcome?.outcome !== "decided" && outcome?.outcome !== "replayed") fail("E_UNEXPECTED_RESULT", 503);
        if (meetingMode && plan.decision === "accepted" && outcome.outcome === "decided") fail("E_MEETING_REQUIRED", 409);
        if (outcome.outcome === "decided" && plan.decision === "accepted") {
          for (const [i, task] of plan.tasks.entries()) {
            await seatGate.write(bearer, { schema: "ai-office.write.v1", synthetic: true, taskId: taskIds[i], attempt: 1,
              eventId: CREATED_EVENT, expectedVersion: 0, type: "task.created",
              payload: { title: task.title, assignee: task.assignee, acceptance: task.acceptance, dependsOn: [] } });
            await faults?.afterTask?.(i + 1);
          }
        }
        // And once more after the task writes, so an accept never outlives the credential either.
        await dot(seatGate, bearer, "office.task:write");
        const stored = Array.isArray(outcome.taskIds) ? outcome.taskIds : [];
        return { status: outcome.status, requestId: plan.requestId, taskIds: stored, decidedAt: iso(outcome.decidedAt),
          replayed: outcome.outcome === "replayed" };
      });
    },
  });
}

/**
 * The owner's read of decisions on their own requests in this room (Account side, on the seat_account pool):
 * { available: true, decisions: Map(requestId -> { status, taskIds, decidedAt }) } or { available: false }.
 */
export function createPgTaskRequestDecisionReader({ pool, environment, accountOfficeId, officeId, roomId, enabled = false } = {}) {
  validPool(pool);
  if (enabled !== true || environment !== "test" || scopeId(accountOfficeId) === null || typeof officeId !== "string" ||
      !TEST_SEAT_OFFICE.test(officeId) || typeof roomId !== "string" || !TEST_SEAT_ROOM.test(roomId)) {
    throw new TypeError("An enabled reader for one Account office and one real-seat room is required");
  }
  const place = [environment, accountOfficeId, officeId, roomId];
  return Object.freeze({
    scope: Object.freeze({ environment, accountOfficeId, officeId, roomId }),
    async read({ tokenHash } = {}) {
      if (!/^[0-9a-f]{64}$/.test(tokenHash ?? "")) return { available: false };
      const text = await ownTransaction(pool, async client => (await client.query(
        `SELECT account_synthetic.${FUNCTIONS.owner.name}($1, $2, $3, $4, $5) AS result`, [...place, tokenHash])).rows[0]?.result ?? null, true);
      if (text === null) return { available: false };
      const rows = JSON.parse(text);
      if (!Array.isArray(rows)) throw new TriageError("E_UNEXPECTED_RESULT", 503);
      const decisions = new Map();
      for (const entry of rows) {
        const decidedAt = iso(entry?.decidedAt);
        if (!UUID.test(entry?.requestId ?? "") || !["accepted", "declined"].includes(entry.status) || !Array.isArray(entry.taskIds) ||
            decidedAt === null || !entry.taskIds.every(id => typeof id === "string" && id.startsWith(`tr-${entry.requestId}-`))) {
          throw new TriageError("E_UNEXPECTED_RESULT", 503);
        }
        decisions.set(entry.requestId, { status: entry.status, taskIds: [...entry.taskIds], decidedAt });
      }
      return { available: true, decisions };
    },
  });
}
