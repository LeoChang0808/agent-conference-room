// N7 B5 (option A of docs/n7-owner-status-reader-options.md): the owner's meeting status source, source only and default
// off. Nothing imports it at runtime, and nothing here migrates, grants or mounts anything on its own.
//
// One reviewed SECURITY DEFINER function, owned by the migrating (operator) role, search_path pinned to
// pg_catalog, pg_temp, EXECUTE revoked from PUBLIC and granted to nobody by its migration:
//
//   account_synthetic.read_owner_meeting_status(environment, Account office, real-seat office, real-seat room,
//                                               session digest, request ID)
//
// In one statement, so one snapshot, it decides who and where (a live unrevoked session and account, an unrevoked owner
// membership of this Account office, that office's binding to exactly this real-seat office and room: the same checks
// as N1's list and N3's owner read), that the request is this owner's own in this room, and reads two records by exact
// key: `meeting-thread:<requestId>` and the room's `seat-generation`. It returns one projected row:
//
//   { found: false }   or
//   { found: true, schema, agenda, phase, version, submitted, decision, generationAdvanced }
//
// submitted: the seats with a stored contribution in the current round (names only, in seat order).
// generationAdvanced: for a v2 thread, whether the room's seat generation is now above the thread's authority pin
// (P1 only ever raises it, so the thread can never be current again); false otherwise.
// Never the contributions' text, the log, the authority pin, a generation number, epochs, scope columns, credentials,
// grants or any other record. Every refusal of who or where is NULL, one answer.
//
// The session digest goes only to this Account service's own database, in this call; never to another service.
// Granting seat_account EXECUTE is a separate reviewed step: OWNER_MEETING_STATUS_ROLE_ENTRY is the exact entry it would
// add to ACCOUNT_FUNCTIONS in ops/seat-test-runtime/db-roles.mjs, and it is not there.

import { scopeId } from "./office-account-read.mjs";
import { withinDeadline } from "./office-account-refresh.mjs";
import { TEST_SEAT_OFFICE, TEST_SEAT_ROOM } from "./office-account-test-seat-board.mjs";
import { checkOwnerMeetingStatus } from "./office-meeting-status.mjs";

const NAME = "read_owner_meeting_status";
const ARGS = "p_environment text, p_account_office_id text, p_office_id text, p_room_id text, p_token_hash text, p_request_id text";
export const OWNER_MEETING_STATUS_SIGNATURE = `account_synthetic.${NAME}(text,text,text,text,text,text)`;
const MIGRATION_LOCK = "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('ai-office:owner-meeting-status-migration'))";
const DB_NOW = "(pg_catalog.floor(pg_catalog.date_part('epoch', pg_catalog.clock_timestamp()) * 1000))::bigint";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX = /^[0-9a-f]{64}$/;

const BODY = `
DECLARE
  v_now bigint;
  v_account text;
  v_own boolean;
  v_record text;
  v_envelope jsonb;
  v_thread jsonb;
  v_schema text;
  v_phase text;
  v_round jsonb;
  v_submitted jsonb;
  v_generation jsonb;
  v_advanced boolean := false;
BEGIN
  IF p_environment IS DISTINCT FROM 'test' OR p_account_office_id IS NULL OR p_office_id IS NULL OR p_room_id IS NULL
     OR p_office_id !~ '^office-test-[A-Za-z0-9][A-Za-z0-9._-]{0,115}$' OR p_room_id !~ '^room-test-[A-Za-z0-9][A-Za-z0-9._-]{0,117}$'
     OR p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$'
     OR p_request_id IS NULL OR p_request_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN NULL;
  END IF;
  v_now := ${DB_NOW};
  v_record := 'meeting-thread:' || p_request_id;
  -- One statement, so one snapshot: who and where (the same owner checks as N1's list and N3's owner read), that the
  -- request is this owner's own in exactly this Account office and real-seat room, and the two records by exact key.
  SELECT s.account_id, r.request_id IS NOT NULL, mt.value::jsonb, sg.value::jsonb
    INTO v_account, v_own, v_envelope, v_generation
    FROM account_synthetic.account_sessions s
    JOIN account_synthetic.accounts a ON a.environment = s.environment AND a.account_id = s.account_id
    JOIN account_synthetic.account_memberships m ON m.environment = s.environment AND m.account_id = s.account_id
    JOIN account_synthetic.account_test_seat_rooms t ON t.environment = m.environment AND t.account_office_id = m.office_id
    LEFT JOIN account_synthetic.account_task_requests r ON r.environment = s.environment AND r.account_office_id = m.office_id
      AND r.account_id = s.account_id AND r.office_id = t.office_id AND r.room_id = t.room_id AND r.request_id = p_request_id::uuid
    LEFT JOIN office_synthetic.room_records mt ON r.request_id IS NOT NULL AND mt.environment = t.environment
      AND mt.office_id = t.office_id AND mt.room_id = t.room_id AND mt.record = v_record
    LEFT JOIN office_synthetic.room_records sg ON r.request_id IS NOT NULL AND sg.environment = t.environment
      AND sg.office_id = t.office_id AND sg.room_id = t.room_id AND sg.record = 'seat-generation'
    WHERE s.environment = p_environment AND s.token_hash = p_token_hash
      AND s.revoked_at IS NULL AND s.expires_at > v_now AND s.idle_expires_at > v_now AND a.revoked_at IS NULL
      AND m.office_id = p_account_office_id AND m.role = 'owner' AND m.revoked_at IS NULL
      AND t.office_id = p_office_id AND t.room_id = p_room_id;
  IF NOT FOUND OR v_own IS NOT TRUE THEN
    RETURN NULL;
  END IF;
  IF v_envelope IS NULL THEN
    RETURN '{"found": false}';
  END IF;
  -- The room envelope of exactly this record, then the thread's outer shape; anything else is refused.
  IF pg_catalog.jsonb_typeof(v_envelope) IS DISTINCT FROM 'object' OR v_envelope->>'schema' IS DISTINCT FROM 'ai-office.room-record.v2'
     OR v_envelope->>'environment' IS DISTINCT FROM p_environment OR v_envelope->>'officeId' IS DISTINCT FROM p_office_id
     OR v_envelope->>'roomId' IS DISTINCT FROM p_room_id OR v_envelope->>'record' IS DISTINCT FROM v_record THEN
    RETURN NULL;
  END IF;
  v_thread := v_envelope->'value';
  v_schema := v_thread->>'schema';
  v_phase := v_thread->>'phase';
  IF pg_catalog.jsonb_typeof(v_thread) IS DISTINCT FROM 'object'
     OR v_schema IS NULL OR v_schema NOT IN ('ai-office.meeting-thread.v1', 'ai-office.meeting-thread.v2')
     OR v_thread->>'requestId' IS DISTINCT FROM p_request_id
     OR v_phase IS NULL OR v_phase NOT IN ('proposal', 'review', 'revision', 'awaiting_decision', 'decided')
     OR pg_catalog.jsonb_typeof(v_thread->'version') IS DISTINCT FROM 'number'
     OR pg_catalog.jsonb_typeof(v_thread->'agenda') IS DISTINCT FROM 'string'
     OR pg_catalog.jsonb_typeof(v_thread->'contributions') IS DISTINCT FROM 'object'
     OR pg_catalog.jsonb_typeof(v_thread->'decision') IS NULL OR pg_catalog.jsonb_typeof(v_thread->'decision') NOT IN ('object', 'null') THEN
    RETURN NULL;
  END IF;
  -- Dot's decision passes only with exactly its six keys; the reader checks every field inside it.
  IF pg_catalog.jsonb_typeof(v_thread->'decision') = 'object' AND (SELECT pg_catalog.array_agg(k ORDER BY k)
       FROM pg_catalog.jsonb_object_keys(v_thread->'decision') AS k) IS DISTINCT FROM
       ARRAY['decidedAt', 'decidedBy', 'evidence', 'summary', 'unresolved', 'workstreams']::text[] THEN
    RETURN NULL;
  END IF;
  -- The current round's seat names only, never what they wrote.
  v_submitted := '[]'::jsonb;
  IF v_phase IN ('proposal', 'review', 'revision') THEN
    v_round := v_thread->'contributions'->v_phase;
    IF pg_catalog.jsonb_typeof(v_round) IS DISTINCT FROM 'object' OR EXISTS (SELECT 1 FROM pg_catalog.jsonb_object_keys(v_round) AS k
         WHERE k NOT IN ('dot', 'claude', 'grok')) THEN
      RETURN NULL;
    END IF;
    SELECT COALESCE(pg_catalog.jsonb_agg(s.seat ORDER BY s.n), '[]'::jsonb) INTO v_submitted
      FROM (VALUES (1, 'dot'), (2, 'claude'), (3, 'grok')) AS s(n, seat)
      WHERE pg_catalog.jsonb_exists(v_round, s.seat);
  END IF;
  -- A v2 pin below the room's current seat generation can never match again: stale for good. Only the comparison leaves.
  IF v_schema = 'ai-office.meeting-thread.v2' THEN
    IF pg_catalog.jsonb_typeof(v_thread->'authority'->'generation') IS DISTINCT FROM 'number'
       OR COALESCE(v_thread->'authority'->>'generation', '') !~ '^[1-9][0-9]{0,15}$' THEN
      RETURN NULL;
    END IF;
    -- P1 stores this record as given (no room envelope): its own schema and this room's office and room.
    IF pg_catalog.jsonb_typeof(v_generation) = 'object' AND v_generation->>'schema' = 'ai-office.seat-generation.v1'
       AND v_generation->>'officeId' = p_office_id AND v_generation->>'roomId' = p_room_id
       AND pg_catalog.jsonb_typeof(v_generation->'generation') = 'number'
       AND COALESCE(v_generation->>'generation', '') ~ '^[1-9][0-9]{0,15}$' THEN
      v_advanced := (v_generation->>'generation')::bigint > (v_thread->'authority'->>'generation')::bigint;
    END IF;
  ELSIF pg_catalog.jsonb_exists(v_thread, 'authority') THEN
    RETURN NULL;
  END IF;
  RETURN pg_catalog.jsonb_build_object('found', true, 'schema', v_schema, 'agenda', v_thread->'agenda', 'phase', v_phase,
    'version', v_thread->'version', 'submitted', v_submitted, 'decision', v_thread->'decision', 'generationAdvanced', v_advanced)::text;
END
`;
const DDL = `CREATE FUNCTION account_synthetic.${NAME}(${ARGS}) RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp AS $owner_meeting$${BODY}$owner_meeting$`;

/** The exact entry a reviewed change would add to ACCOUNT_FUNCTIONS (ops/seat-test-runtime/db-roles.mjs). Not added here. */
export const OWNER_MEETING_STATUS_ROLE_ENTRY = Object.freeze({
  name: `account_synthetic.${NAME}`,
  signature: OWNER_MEETING_STATUS_SIGNATURE,
  module: "../../cloudflare-room/src/office-account-meeting-status-pg.mjs",
  check: "ownerMeetingStatusFunctionState",
});

export class OwnerMeetingStatusError extends Error {
  constructor(code) { super(code); this.name = "OwnerMeetingStatusError"; this.code = code; }
}
const fail = code => { throw new OwnerMeetingStatusError(code); };
function validPool(pool) {
  if (typeof pool?.connect !== "function") throw new TypeError("A PostgreSQL pool is required");
}

async function transaction(pool, work, readOnly) {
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

async function prerequisites(client) {
  const { rows: [row] } = await client.query(`SELECT (
    pg_catalog.to_regclass('account_synthetic.account_task_requests') IS NOT NULL AND
    pg_catalog.to_regclass('account_synthetic.account_test_seat_rooms') IS NOT NULL AND
    pg_catalog.to_regclass('office_synthetic.room_records') IS NOT NULL)::text AS ready`);
  return row?.ready === "true";
}

/**
 * "current" only for the exact reviewed function: the only one of its name, this body, SECURITY DEFINER, VOLATILE,
 * search_path pinned, text result, these arguments, plpgsql, owned by the task-request table's owner, no PUBLIC EXECUTE.
 * "absent" before the migration or its prerequisites; "unexpected" for anything else. Reads the catalog only.
 */
export async function ownerMeetingStatusFunctionState(client) {
  if (typeof client?.query !== "function") throw new TypeError("A PostgreSQL client is required");
  if (!await prerequisites(client)) return "absent";
  const { rows } = await client.query(`SELECT p.prosrc, p.prosecdef::text AS definer, p.provolatile::text AS volatile,
      pg_catalog.array_to_string(p.proconfig, '|') AS config, pg_catalog.format_type(p.prorettype, NULL) AS returns,
      pg_catalog.pg_get_function_identity_arguments(p.oid) AS args, l.lanname, p.oid::regprocedure::text AS signature,
      (p.proowner = c.relowner)::text AS same_owner,
      pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE')::text AS public_execute
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_catalog.pg_language l ON l.oid = p.prolang
    CROSS JOIN (SELECT relowner FROM pg_catalog.pg_class WHERE oid = 'account_synthetic.account_task_requests'::regclass) c
    WHERE n.nspname = 'account_synthetic' AND p.proname = $1`, [NAME]);
  if (rows.length === 0) return "absent";
  const [row] = rows;
  return rows.length === 1 && row.prosrc === BODY && row.definer === "true" && row.volatile === "v" &&
    row.config === "search_path=pg_catalog, pg_temp" && row.returns === "text" && row.args === ARGS && row.lanname === "plpgsql" &&
    row.signature === OWNER_MEETING_STATUS_SIGNATURE && row.same_owner === "true" && row.public_execute === "false"
    ? "current" : "unexpected";
}

/** Operator only, explicit, idempotent: creates the function once (EXECUTE revoked from PUBLIC, granted to nobody). */
export async function migrateOwnerMeetingStatus({ pool } = {}) {
  validPool(pool);
  return transaction(pool, async client => {
    await client.query(MIGRATION_LOCK);
    if (!await prerequisites(client)) fail("E_PREREQUISITE");
    const state = await ownerMeetingStatusFunctionState(client);
    if (state === "unexpected") fail("E_UNEXPECTED_SHAPE");
    if (state === "current") return { status: "present" };
    await client.query(DDL);
    await client.query(`REVOKE ALL ON FUNCTION ${OWNER_MEETING_STATUS_SIGNATURE} FROM PUBLIC`);
    if (await ownerMeetingStatusFunctionState(client) !== "current") fail("E_UNEXPECTED_SHAPE");
    return { status: "created" };
  }, false);
}

export async function checkOwnerMeetingStatusFunction({ pool } = {}) {
  validPool(pool);
  return transaction(pool, async client => ({ state: await ownerMeetingStatusFunctionState(client) }), true);
}

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const exact = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

/**
 * The owner status from the function's row, or null: v1 reads as "unbound"; v2 as "stale" when the room's generation
 * has passed the pin, otherwise "unconfirmed". Never "current": that needs the core's live all-seat check.
 */
export function ownerStatusFromSqlProjection(row, requestId) {
  if (!exact(row, ["found", "schema", "agenda", "phase", "version", "submitted", "decision", "generationAdvanced"]) || row.found !== true ||
    typeof row.generationAdvanced !== "boolean" || !["ai-office.meeting-thread.v1", "ai-office.meeting-thread.v2"].includes(row.schema) ||
    (row.schema === "ai-office.meeting-thread.v1" && row.generationAdvanced)) return null;
  const status = { requestId, agenda: row.agenda, phase: row.phase, version: row.version, submitted: row.submitted,
    authorityStatus: row.schema === "ai-office.meeting-thread.v1" ? "unbound" : row.generationAdvanced ? "stale" : "unconfirmed",
    decision: row.decision === null ? null : structuredClone(row.decision) };
  return checkOwnerMeetingStatus(status) === null ? null : Object.freeze(status);
}

/**
 * The Account-side source for B3's route: read({ tokenHash, requestId }) -> { available: true, meeting: status | null }
 * or { available: false }. Only on this Account service's own seat_account pool; the digest never leaves it.
 */
export function createPgOwnerMeetingStatusSource({ pool, environment, accountOfficeId, officeId, roomId, timeoutMs = 3000, enabled = false } = {}) {
  validPool(pool);
  if (enabled !== true || environment !== "test" || scopeId(accountOfficeId) === null || typeof officeId !== "string" ||
    !TEST_SEAT_OFFICE.test(officeId) || typeof roomId !== "string" || !TEST_SEAT_ROOM.test(roomId) ||
    !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000) {
    throw new TypeError("An enabled source for one Account office and one real-seat room is required");
  }
  const place = [environment, accountOfficeId, officeId, roomId];
  return Object.freeze({
    scope: Object.freeze({ environment, accountOfficeId, officeId, roomId }),
    async read({ tokenHash, requestId } = {}) {
      if (typeof tokenHash !== "string" || !HEX.test(tokenHash) || typeof requestId !== "string" || !UUID.test(requestId)) return { available: false };
      const text = await withinDeadline(timeoutMs, () => transaction(pool, async client => (await client.query(
        `SELECT account_synthetic.${NAME}($1, $2, $3, $4, $5, $6) AS result`, [...place, tokenHash, requestId])).rows[0]?.result ?? null, true));
      if (text === null) return { available: false };
      const row = JSON.parse(text);
      if (exact(row, ["found"]) && row.found === false) return { available: true, meeting: null };
      const meeting = ownerStatusFromSqlProjection(row, requestId);
      if (meeting === null) fail("E_UNEXPECTED_RESULT");
      return { available: true, meeting };
    },
  });
}
