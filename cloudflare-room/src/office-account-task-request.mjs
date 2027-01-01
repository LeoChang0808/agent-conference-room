// Owner task-request intake for the real-seat Test room. Default off: the Account
// server mounts it only with one explicit option, and nothing imports it otherwise.
//
// The owner writes a request (title, description, a client idempotency key); it is
// stored as "pending" and nothing else happens: no provider call, no seat
// assignment, no grant. Dot's leadership reads pending requests later through its
// own reviewed path; it never acts as the owner.
//
// The least-privilege Account role (seat_account) gets no right on the table. It may
// only EXECUTE two reviewed SECURITY DEFINER functions, owned by the migrating
// (operator) role, search_path pinned to pg_catalog, pg_temp, EXECUTE revoked from
// PUBLIC:
//
//   submit_task_request  one call decides and writes at once: the database clock, a
//                        per-office lock, the caller's session digest and CSRF digest
//                        matched to a live unrevoked session and account, an unrevoked
//                        owner membership of the server's Account office, and that
//                        office's binding to exactly this real-seat office and room, all
//                        held FOR SHARE; then the idempotency key (same key and content:
//                        the first answer again; same key, other content: conflict), the
//                        pending limit (50 per room) and the insert. Every refusal of
//                        who or where is NULL, one answer.
//   list_task_requests   the same session, owner and room checks without CSRF or locks;
//                        this owner's requests in this room, newest first, at most 21.
//
// The caller never chooses the time, the account, the status or the request id.

import { readFile } from "node:fs/promises";
import { scopeId } from "./office-account-read.mjs";
import { TEST_SEAT_OFFICE, TEST_SEAT_ROOM } from "./office-account-test-seat-board.mjs";
import { withinDeadline } from "./office-account-refresh.mjs";

const SCHEMA = new URL("../schema/office-account-task-request-postgres.sql", import.meta.url);
const TABLE = "account_synthetic.account_task_requests";
const LOCK = "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('ai-office:task-request-migration'))";
export const TASK_REQUEST_LIMITS = Object.freeze({ title: 120, description: 2000, pendingPerRoom: 50, list: 20, bodyBytes: 8192 });
export const REQUEST_KEY = /^[A-Za-z0-9_-]{16,64}$/;
const HEX = /^[0-9a-f]{64}$/;
// Title: no control characters (C0, DEL, C1) and no leading or trailing whitespace. Description: the same controls except \n.
const TITLE_BAD = /[\u0000-\u001f\u007f-\u009f]/u;
const DESCRIPTION_BAD = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/u;
const DB_NOW = "(pg_catalog.floor(pg_catalog.date_part('epoch', pg_catalog.clock_timestamp()) * 1000))::bigint";

export const SUBMIT_FUNCTION = "account_synthetic.submit_task_request";
export const LIST_FUNCTION = "account_synthetic.list_task_requests";
const SUBMIT_ARGS = "p_environment text, p_account_office_id text, p_office_id text, p_room_id text, p_token_hash text, " +
  "p_csrf_hash text, p_request_key text, p_title text, p_description text";
const LIST_ARGS = "p_environment text, p_account_office_id text, p_office_id text, p_room_id text, p_token_hash text";
export const SUBMIT_SIGNATURE = `${SUBMIT_FUNCTION}(text,text,text,text,text,text,text,text,text)`;
export const LIST_SIGNATURE = `${LIST_FUNCTION}(text,text,text,text,text)`;

// The owner check both functions share. $session$ is replaced by the CSRF clause and the lock clause.
const OWNER = (csrf, lock) => `
  SELECT s.account_id INTO v_account
    FROM account_synthetic.account_sessions s
    JOIN account_synthetic.accounts a ON a.environment = s.environment AND a.account_id = s.account_id
    JOIN account_synthetic.account_memberships m ON m.environment = s.environment AND m.account_id = s.account_id
    JOIN account_synthetic.account_test_seat_rooms t ON t.environment = m.environment AND t.account_office_id = m.office_id
    WHERE s.environment = p_environment AND s.token_hash = p_token_hash${csrf}
      AND s.revoked_at IS NULL AND s.expires_at > v_now AND s.idle_expires_at > v_now AND a.revoked_at IS NULL
      AND m.office_id = p_account_office_id AND m.role = 'owner' AND m.revoked_at IS NULL
      AND t.office_id = p_office_id AND t.room_id = p_room_id${lock};
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;`;
const SCOPE_CHECK = `p_environment IS DISTINCT FROM 'test' OR p_account_office_id IS NULL OR p_office_id IS NULL OR p_room_id IS NULL
     OR p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$'`;

const SUBMIT_BODY = `
DECLARE
  v_now bigint;
  v_account text;
  v_found record;
  v_pending integer;
  v_id uuid;
BEGIN
  IF ${SCOPE_CHECK}
     OR p_csrf_hash IS NULL OR p_csrf_hash !~ '^[0-9a-f]{64}$' OR p_request_key IS NULL OR p_request_key !~ '^[A-Za-z0-9_-]{16,64}$'
     OR p_title IS NULL OR p_description IS NULL OR pg_catalog.char_length(p_title) NOT BETWEEN 1 AND 120
     OR pg_catalog.char_length(p_description) > 2000 OR p_title ~ '[\\x01-\\x1f\\x7f-\\x9f]' OR p_title ~ '^[[:space:]]|[[:space:]]$'
     OR p_description ~ '[\\x01-\\x09\\x0b-\\x1f\\x7f-\\x9f]' THEN
    RETURN NULL;
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('ai-office:task-request:' || p_account_office_id));
  v_now := ${DB_NOW};
${OWNER(" AND s.csrf_hash = p_csrf_hash", "\n    FOR SHARE OF s, a, m, t")}
  -- An owner row lock may have waited while the session expired. Recheck the
  -- database clock and authority after all locks are acquired.
  v_now := ${DB_NOW};
${OWNER(" AND s.csrf_hash = p_csrf_hash", "")}
  SELECT r.request_id, r.office_id, r.room_id, r.title, r.description, r.status, r.created_at INTO v_found
    FROM account_synthetic.account_task_requests r
    WHERE r.environment = p_environment AND r.account_office_id = p_account_office_id AND r.account_id = v_account
      AND r.request_key = p_request_key;
  IF FOUND THEN
    IF v_found.office_id = p_office_id AND v_found.room_id = p_room_id AND v_found.title = p_title
       AND v_found.description = p_description THEN
      RETURN pg_catalog.json_build_object('outcome', 'replayed', 'requestId', v_found.request_id, 'status', v_found.status,
        'createdAt', v_found.created_at)::text;
    END IF;
    RETURN '{"outcome":"conflict"}';
  END IF;
  -- Unresolved only: once Dot's decisions table exists (N3), a decided request no longer counts toward the limit.
  IF pg_catalog.to_regclass('account_synthetic.account_task_request_decisions') IS NULL THEN
    SELECT pg_catalog.count(*) INTO v_pending FROM account_synthetic.account_task_requests r
      WHERE r.environment = p_environment AND r.office_id = p_office_id AND r.room_id = p_room_id AND r.status = 'pending';
  ELSE
    SELECT pg_catalog.count(*) INTO v_pending FROM account_synthetic.account_task_requests r
      WHERE r.environment = p_environment AND r.office_id = p_office_id AND r.room_id = p_room_id AND r.status = 'pending'
        AND NOT EXISTS (SELECT 1 FROM account_synthetic.account_task_request_decisions d
          WHERE d.environment = r.environment AND d.request_id = r.request_id);
  END IF;
  IF v_pending >= 50 THEN
    RETURN '{"outcome":"limit"}';
  END IF;
  v_id := pg_catalog.gen_random_uuid();
  INSERT INTO account_synthetic.account_task_requests (environment, request_id, account_office_id, office_id, room_id, account_id,
      request_key, title, description, status, created_at)
    VALUES (p_environment, v_id, p_account_office_id, p_office_id, p_room_id, v_account, p_request_key, p_title, p_description,
      'pending', v_now);
  RETURN pg_catalog.json_build_object('outcome', 'created', 'requestId', v_id, 'status', 'pending', 'createdAt', v_now)::text;
END
`;

const LIST_BODY = `
DECLARE
  v_now bigint;
  v_account text;
BEGIN
  IF ${SCOPE_CHECK} THEN
    RETURN NULL;
  END IF;
  v_now := ${DB_NOW};
${OWNER("", "")}
  RETURN (SELECT COALESCE(pg_catalog.json_agg(pg_catalog.json_build_object('requestId', x.request_id,
      'requestKey', x.request_key, 'title', x.title, 'description', x.description, 'status', x.status, 'createdAt', x.created_at)
      ORDER BY x.created_at DESC, x.request_id), '[]'::json)::text
    FROM (SELECT r.request_id, r.request_key, r.title, r.description, r.status, r.created_at
      FROM account_synthetic.account_task_requests r
      WHERE r.environment = p_environment AND r.account_office_id = p_account_office_id AND r.account_id = v_account
        AND r.office_id = p_office_id AND r.room_id = p_room_id
      ORDER BY r.created_at DESC, r.request_id LIMIT 21) x);
END
`;

// The submit body as first reviewed and pushed (0fc1bd6), whose limit also counted decided requests. The migration
// replaces exactly this body, and no other, with the current one; until then the function reads as "previous".
const PREVIOUS_SUBMIT_BODY = SUBMIT_BODY.replace(`  -- Unresolved only: once Dot's decisions table exists (N3), a decided request no longer counts toward the limit.
  IF pg_catalog.to_regclass('account_synthetic.account_task_request_decisions') IS NULL THEN
    SELECT pg_catalog.count(*) INTO v_pending FROM account_synthetic.account_task_requests r
      WHERE r.environment = p_environment AND r.office_id = p_office_id AND r.room_id = p_room_id AND r.status = 'pending';
  ELSE
    SELECT pg_catalog.count(*) INTO v_pending FROM account_synthetic.account_task_requests r
      WHERE r.environment = p_environment AND r.office_id = p_office_id AND r.room_id = p_room_id AND r.status = 'pending'
        AND NOT EXISTS (SELECT 1 FROM account_synthetic.account_task_request_decisions d
          WHERE d.environment = r.environment AND d.request_id = r.request_id);
  END IF;`, `  SELECT pg_catalog.count(*) INTO v_pending FROM account_synthetic.account_task_requests r
    WHERE r.environment = p_environment AND r.office_id = p_office_id AND r.room_id = p_room_id AND r.status = 'pending';`);
const FUNCTIONS = Object.freeze({
  submit: { name: "submit_task_request", args: SUBMIT_ARGS, body: SUBMIT_BODY, previous: PREVIOUS_SUBMIT_BODY, types: "(text, text, text, text, text, text, text, text, text)" },
  list: { name: "list_task_requests", args: LIST_ARGS, body: LIST_BODY, types: "(text, text, text, text, text)" },
});
const ddl = fn => `CREATE FUNCTION account_synthetic.${fn.name}(${fn.args}) RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp AS $task$${fn.body}$task$`;

const COLUMNS = "account_id:text:C:t,account_office_id:text:C:t,created_at:bigint::t,description:text::t,environment:text::t," +
  "office_id:text:C:t,request_id:uuid::t,request_key:text:C:t,room_id:text:C:t,status:text::t,title:text::t";
const REVIEWED_CONSTRAINTS = [
  "account_task_requests_created_at_check c CHECK ((created_at > 0))",
  "account_task_requests_description_check c CHECK ((char_length(description) <= 2000))",
  "account_task_requests_environment_account_office_id_accoun_fkey f FOREIGN KEY (environment, account_office_id, account_id) REFERENCES account_synthetic.account_memberships(environment, office_id, account_id)",
  "account_task_requests_environment_account_office_id_fkey f FOREIGN KEY (environment, account_office_id) REFERENCES account_synthetic.account_test_seat_rooms(environment, account_office_id)",
  "account_task_requests_environment_check c CHECK ((environment = 'test'::text))",
  "account_task_requests_key u UNIQUE (environment, account_office_id, account_id, request_key)",
  "account_task_requests_office_id_check c CHECK ((office_id ~ '^office-test-[A-Za-z0-9][A-Za-z0-9._-]{0,115}$'::text))",
  "account_task_requests_pkey p PRIMARY KEY (environment, request_id)",
  "account_task_requests_request_key_check c CHECK ((request_key ~ '^[A-Za-z0-9_-]{16,64}$'::text))",
  "account_task_requests_room_id_check c CHECK ((room_id ~ '^room-test-[A-Za-z0-9][A-Za-z0-9._-]{0,117}$'::text))",
  "account_task_requests_status_check c CHECK ((status = 'pending'::text))",
  "account_task_requests_title_check c CHECK (((char_length(title) >= 1) AND (char_length(title) <= 120)))",
].sort().join("\n");
const REVIEWED_INDEXES = [
  "CREATE INDEX account_task_requests_room ON account_synthetic.account_task_requests USING btree (environment, office_id, room_id, status)",
  "CREATE UNIQUE INDEX account_task_requests_key ON account_synthetic.account_task_requests USING btree (environment, account_office_id, account_id, request_key)",
  "CREATE UNIQUE INDEX account_task_requests_pkey ON account_synthetic.account_task_requests USING btree (environment, request_id)",
].sort().join("\n");

export class TaskRequestError extends Error {
  constructor(code) { super(code); this.name = "TaskRequestError"; this.code = code; }
}
const fail = code => { throw new TaskRequestError(code); };
function validPool(pool) {
  if (typeof pool?.connect !== "function") throw new TypeError("A PostgreSQL pool is required");
}

async function transaction(pool, work, { readOnly = false, timeout = "5s" } = {}) {
  const client = await pool.connect();
  let broken = false;
  const lost = () => { broken = true; };
  client.on?.("error", lost);
  try {
    await client.query(`BEGIN ISOLATION LEVEL READ COMMITTED ${readOnly ? "READ ONLY" : "READ WRITE"}`);
    await client.query(`SET LOCAL statement_timeout = '${timeout}'`);
    await client.query(`SET LOCAL lock_timeout = '${timeout}'`);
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

/** The table exactly as reviewed: columns, constraints and the one room index. */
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
  return row;
}

/**
 * One function exactly as reviewed: the only function of that name in the schema, this body, SECURITY DEFINER,
 * search_path exactly "pg_catalog, pg_temp", owned by the table's owner, plpgsql, VOLATILE, returning text, no
 * PUBLIC EXECUTE. "current", "absent" or "unexpected". It only reads the catalog.
 */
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
    row.config === "search_path=pg_catalog, pg_temp" && row.returns === "text" && row.lanname === "plpgsql" &&
    row.args === fn.args && row.same_owner === "true" && row.public_execute === "false";
  if (reviewed && row.prosrc === fn.body) return "current";
  return reviewed && fn.previous !== undefined && row.prosrc === fn.previous ? "previous" : "unexpected";
}
const tableExists = async client =>
  (await client.query(`SELECT (pg_catalog.to_regclass('${TABLE}') IS NOT NULL)::text AS present`)).rows[0]?.present === "true";

/** Check only (the DB-role hook): the state of submit_task_request on the caller's client. */
export async function submitFunctionState(client) {
  if (typeof client?.query !== "function") throw new TypeError("A PostgreSQL client is required");
  return await tableExists(client) ? functionShape(client, FUNCTIONS.submit) : "absent";
}
/** Check only (the DB-role hook): the state of list_task_requests on the caller's client. */
export async function listFunctionState(client) {
  if (typeof client?.query !== "function") throw new TypeError("A PostgreSQL client is required");
  return await tableExists(client) ? functionShape(client, FUNCTIONS.list) : "absent";
}
/** Both checks in one READ ONLY transaction: { state: "current" } only when both are current. */
export async function checkTaskRequestFunctions({ pool } = {}) {
  validPool(pool);
  return transaction(pool, async client => {
    const states = [await submitFunctionState(client), await listFunctionState(client)];
    return { state: states.every(state => state === "current") ? "current" : states.includes("unexpected") ? "unexpected" : "absent" };
  }, { readOnly: true });
}

const reviewedTable = row => row.columns === COLUMNS && typeof row.constraints === "string" &&
  row.constraints.split("\n").sort().join("\n") === REVIEWED_CONSTRAINTS &&
  typeof row.indexes === "string" && row.indexes.split("\n").sort().join("\n") === REVIEWED_INDEXES;

/**
 * Creates the table and both functions once, or confirms their exact reviewed shape. Run as the operator.
 * { status: "created" | "present" }. Anything else in their place is refused (E_UNEXPECTED_SHAPE), never repaired.
 */
export async function migrateTaskRequests({ pool } = {}) {
  validPool(pool);
  const statements = (await readFile(SCHEMA, "utf8")).replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean);
  return transaction(pool, async client => {
    await client.query(LOCK);
    const { rows: [found] } = await client.query(`SELECT
      (pg_catalog.to_regclass('account_synthetic.account_test_seat_rooms') IS NOT NULL)::text AS bindings,
      (pg_catalog.to_regclass('${TABLE}') IS NOT NULL)::text AS requests`);
    if (found.bindings !== "true") fail("E_PREREQUISITE");
    let created = false;
    if (found.requests !== "true") {
      for (const sql of statements) await client.query(sql);
      created = true;
    }
    if (!reviewedTable(await tableShape(client))) fail("E_UNEXPECTED_SHAPE");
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

const codePoints = value => [...value].length;
/**
 * The request body as the contract names it, or null: exactly requestKey, title and description; lengths in code
 * points; no control characters (description may hold \n); no leading or trailing whitespace on the title.
 */
export function taskRequestInput(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const keys = Object.keys(value).sort();
  if (keys.length !== 3 || keys[0] !== "description" || keys[1] !== "requestKey" || keys[2] !== "title") return null;
  const { requestKey, title, description } = value;
  if (typeof requestKey !== "string" || !REQUEST_KEY.test(requestKey) || typeof title !== "string" || typeof description !== "string") return null;
  if (!title.isWellFormed() || !description.isWellFormed()) return null;
  const titleLength = codePoints(title);
  if (titleLength < 1 || titleLength > TASK_REQUEST_LIMITS.title || TITLE_BAD.test(title) || title.trim() !== title) return null;
  if (codePoints(description) > TASK_REQUEST_LIMITS.description || DESCRIPTION_BAD.test(description)) return null;
  return { requestKey, title, description };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const iso = ms => Number.isSafeInteger(ms) && ms > 0 ? new Date(ms).toISOString() : null;
function request(entry) {
  if (entry === null || typeof entry !== "object" || !UUID.test(entry.requestId ?? "") || entry.status !== "pending") return null;
  const createdAt = iso(entry.createdAt);
  return createdAt ? { requestId: entry.requestId, status: "pending", createdAt } : null;
}

/**
 * The service the Account server mounts: submit and list for the one Account office and real-seat room it serves.
 * Every refusal of who or where is { status: "unauthenticated" } / { available: false }.
 */
export function createPgTaskRequestService({ pool, environment, accountOfficeId, officeId, roomId, timeoutMs = 3000, enabled = false } = {}) {
  validPool(pool);
  if (enabled !== true || environment !== "test" || scopeId(accountOfficeId) === null || typeof officeId !== "string" ||
      !TEST_SEAT_OFFICE.test(officeId) || typeof roomId !== "string" || !TEST_SEAT_ROOM.test(roomId) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000) {
    throw new TypeError("An enabled Test service for one Account office and one real-seat room is required");
  }
  const scope = Object.freeze({ environment, accountOfficeId, officeId, roomId });
  const place = [environment, accountOfficeId, officeId, roomId];
  return Object.freeze({
    scope,
    async submit({ tokenHash, csrfHash, requestKey, title, description } = {}) {
      if (!HEX.test(tokenHash ?? "") || !HEX.test(csrfHash ?? "") || taskRequestInput({ requestKey, title, description }) === null) {
        return { status: "invalid" };
      }
      const text = await withinDeadline(timeoutMs, () => transaction(pool, async client => (await client.query(
        `SELECT ${SUBMIT_FUNCTION}($1, $2, $3, $4, $5, $6, $7, $8, $9) AS result`,
        [...place, tokenHash, csrfHash, requestKey, title, description])).rows[0]?.result ?? null));
      if (text === null) return { status: "unauthenticated" };
      const value = JSON.parse(text);
      if (value?.outcome === "conflict" || value?.outcome === "limit") return { status: value.outcome };
      const made = (value?.outcome === "created" || value?.outcome === "replayed") && request(value);
      if (!made) throw new TaskRequestError("E_UNEXPECTED_RESULT");
      return { status: value.outcome, request: made };
    },
    async list({ tokenHash } = {}) {
      if (!HEX.test(tokenHash ?? "")) return { available: false };
      const text = await withinDeadline(timeoutMs, () => transaction(pool, async client => (await client.query(
        `SELECT ${LIST_FUNCTION}($1, $2, $3, $4, $5) AS result`, [...place, tokenHash])).rows[0]?.result ?? null, { readOnly: true }));
      if (text === null) return { available: false };
      const rows = JSON.parse(text);
      if (!Array.isArray(rows)) throw new TaskRequestError("E_UNEXPECTED_RESULT");
      const requests = rows.slice(0, TASK_REQUEST_LIMITS.list).map(entry => {
        const base = request(entry);
        if (!base || !REQUEST_KEY.test(entry.requestKey ?? "") || typeof entry.title !== "string" || typeof entry.description !== "string") {
          throw new TaskRequestError("E_UNEXPECTED_RESULT");
        }
        return { requestId: base.requestId, requestKey: entry.requestKey, title: entry.title, description: entry.description,
          status: base.status, createdAt: base.createdAt };
      });
      return { available: true, requests, truncated: rows.length > TASK_REQUEST_LIMITS.list };
    },
  });
}
