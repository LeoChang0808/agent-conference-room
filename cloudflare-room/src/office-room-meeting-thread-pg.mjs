// N7 persistence only, default off. No routes, task creation, grants or provider calls.
// Operator applies the reviewed predicate migration separately; only the core role
// gets EXECUTE when a future wiring enables it. Account does not see these records.
import { createRoomMeetingThreads, meetingAuthorityMatches, MeetingError, readMeetingThread } from "./office-room-meeting-thread.mjs";
import { createSeatCredentialTaskGate } from "./office-room-seat-credential.mjs";
import { inRoomTransaction } from "./office-room-task-request-triage.mjs";
import { TEST_SEAT_OFFICE, TEST_SEAT_ROOM } from "./office-account-test-seat-board.mjs";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const NAME = "meeting_request_is_pending";
const SIGNATURE = "account_synthetic.meeting_request_is_pending(text,text,text,text)";
const ARGS = "p_environment text, p_office_id text, p_room_id text, p_request_id text";
const MIGRATION_LOCK = "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('ai-office:meeting-request-migration'))";
// Same N1/N3 binding. Return only one boolean; hold the request and binding row
// through commit. N3 also holds the room anchor before deciding the request.
// Recheck after any row-lock wait so a concurrent decision cannot look pending.
const BODY = `
BEGIN
  IF p_environment IS DISTINCT FROM 'test' OR p_office_id IS NULL OR p_room_id IS NULL OR p_request_id IS NULL
     OR p_office_id !~ '^office-test-[A-Za-z0-9][A-Za-z0-9._-]{0,115}$' OR p_room_id !~ '^room-test-[A-Za-z0-9][A-Za-z0-9._-]{0,117}$'
     OR p_request_id !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN
    RETURN false;
  END IF;
  PERFORM 1 FROM account_synthetic.account_task_requests r
    JOIN account_synthetic.account_test_seat_rooms t ON t.environment = r.environment
      AND t.account_office_id = r.account_office_id AND t.office_id = r.office_id AND t.room_id = r.room_id
    WHERE r.environment = p_environment AND r.office_id = p_office_id AND r.room_id = p_room_id
      AND r.request_id = p_request_id::uuid AND r.status = 'pending'
    FOR SHARE OF r, t;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  RETURN NOT EXISTS (SELECT 1 FROM account_synthetic.account_task_request_decisions d
    WHERE d.environment = p_environment AND d.request_id = p_request_id::uuid);
END
`;
const DDL = `CREATE FUNCTION account_synthetic.${NAME}(${ARGS}) RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp AS $meeting$${BODY}$meeting$`;
const fail = (code, status = 503) => { throw new MeetingError(code, status); };
const validPool = pool => {
  if (typeof pool?.connect !== "function") throw new TypeError("A PostgreSQL pool is required");
};

async function transaction(pool, work, readOnly = false) {
  const client = await pool.connect();
  let broken = false;
  const lost = () => { broken = true; };
  client.on?.("error", lost);
  try {
    await client.query(`BEGIN ISOLATION LEVEL READ COMMITTED ${readOnly ? "READ ONLY" : "READ WRITE"}`);
    await client.query("SET LOCAL statement_timeout = '5s'");
    await client.query("SET LOCAL lock_timeout = '5s'");
    const result = await work(client);
    const committed = await client.query("COMMIT");
    if (committed.command !== "COMMIT") fail("E_NOT_COMMITTED");
    return result;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { broken = true; }
    throw error;
  } finally {
    client.release(broken);
    if (!broken) client.off?.("error", lost);
  }
}

async function prerequisites(client) {
  const { rows: [v] } = await client.query(`SELECT (
    pg_catalog.to_regclass('account_synthetic.account_task_requests') IS NOT NULL AND
    pg_catalog.to_regclass('account_synthetic.account_test_seat_rooms') IS NOT NULL AND
    pg_catalog.to_regclass('account_synthetic.account_task_request_decisions') IS NOT NULL)::text AS ready`);
  return v?.ready === "true";
}

/** Only the exact reviewed function is considered current, never overwrite an unexpected function. */
export async function meetingRequestFunctionState(client) {
  if (typeof client?.query !== "function") throw new TypeError("A PostgreSQL client is required");
  if (!await prerequisites(client)) return "absent";
  const { rows } = await client.query(`SELECT p.prosrc, p.prosecdef::text AS definer, p.provolatile::text AS volatile,
    pg_catalog.array_to_string(p.proconfig, '|') AS config, pg_catalog.format_type(p.prorettype, NULL) AS returns,
    pg_catalog.pg_get_function_identity_arguments(p.oid) AS args, l.lanname,
    (p.proowner = c.relowner)::text AS same_owner,
    pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE')::text AS public_execute
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_catalog.pg_language l ON l.oid = p.prolang
    CROSS JOIN (SELECT relowner FROM pg_catalog.pg_class WHERE oid = 'account_synthetic.account_task_request_decisions'::regclass) c
    WHERE n.nspname = 'account_synthetic' AND p.proname = $1`, [NAME]);
  if (rows.length === 0) return "absent";
  const [row] = rows;
  return rows.length === 1 && row.prosrc === BODY && row.definer === "true" && row.volatile === "v" &&
    row.config === "search_path=pg_catalog, pg_temp" && row.returns === "boolean" && row.args === ARGS &&
    row.lanname === "plpgsql" && row.same_owner === "true" && row.public_execute === "false" ? "current" : "unexpected";
}

export async function migrateMeetingRequests({ pool } = {}) {
  validPool(pool);
  return transaction(pool, async client => {
    await client.query(MIGRATION_LOCK);
    if (!await prerequisites(client)) fail("E_PREREQUISITE");
    const state = await meetingRequestFunctionState(client);
    if (state === "unexpected") fail("E_UNEXPECTED_SHAPE");
    if (state === "current") return { status: "present" };
    await client.query(DDL);
    await client.query(`REVOKE ALL ON FUNCTION ${SIGNATURE} FROM PUBLIC`);
    if (await meetingRequestFunctionState(client) !== "current") fail("E_UNEXPECTED_SHAPE");
    return { status: "created" };
  });
}

export async function checkMeetingRequestFunction({ pool } = {}) {
  validPool(pool);
  return transaction(pool, async client => ({ state: await meetingRequestFunctionState(client) }), true);
}

/** PostgreSQL adapter for one real-seat Test room; no DB access whatsoever while disabled.
 * The N7 core checks pending on new mutations; historical exact replay and read are safe.
 * Every access is gated on the same room-lock/connection and re-inspected immediately
 * before transaction return (expiry may change during the SQL request-row lock).
 */
export function createPgRoomMeetingThreads({ pool, environment, officeId, roomId, now, gate, enabled = false, limits } = {}) {
  validPool(pool);
  if (environment !== "test" || typeof officeId !== "string" || !TEST_SEAT_OFFICE.test(officeId) ||
    typeof roomId !== "string" || !TEST_SEAT_ROOM.test(roomId) || typeof now !== "function" ||
    typeof gate?.checkpoint?.read !== "function" || typeof gate.limits?.maxTextLength !== "number") {
    throw new TypeError("One real-seat Test room, clock and gate options are required");
  }
  const scope = Object.freeze({ environment, officeId, roomId });
  const meetingRecordCheck = (value, partition, requestId) => readMeetingThread(value, partition, requestId) === value;
  const runInRoom = work => inRoomTransaction(pool, scope, async ({ query, openStore }) => {
    const seatGate = createSeatCredentialTaskGate({ openStore, ...scope, now, enabled: true, profile: "test-seat",
      limits: gate.limits, requestsPerMinute: gate.requestsPerMinute, cursorTtlMs: gate.cursorTtlMs, checkpoint: gate.checkpoint, internalMeetingAuthority: true });
    const port = openStore({ ...scope, enabled: true, meetingRecordCheck });
    let inspected;
    let writtenPin;
    let observedPin;
    const result = await port.transaction(async tx => {
      const value = await work({
        get: async record => {
          const value = await tx.get(record);
          if (record.startsWith("meeting-thread:")) observedPin = value?.authority;
          return value;
        },
        put: async (record, value) => {
          await tx.put(record, value);
          if (record.startsWith("meeting-thread:")) writtenPin = value.authority;
        },
        authority: () => {
          if (!inspected) fail("E_UNEXPECTED_RESULT");
          return seatGate.meetingAuthority(inspected.bearer);
        },
        inspect: async bearer => {
          const who = await seatGate.inspect(bearer);
          inspected = { bearer, who };
          return who;
        },
        requestOpen: async id => {
          if (typeof id !== "string" || !UUID.test(id)) fail("E_INVALID_REQUEST", 400);
          const { rows } = await query(`SELECT ${SIGNATURE.split("(")[0]}($1, $2, $3, $4)::text AS pending`, [environment, officeId, roomId, id]);
          if (rows.length !== 1 || !["true", "false"].includes(rows[0]?.pending)) fail("E_UNEXPECTED_RESULT");
          return rows[0].pending === "true";
        },
      });
      if (!inspected) fail("E_UNEXPECTED_RESULT");
      const fresh = await seatGate.inspect(inspected.bearer);
      if (fresh.seat !== inspected.who.seat || fresh.scopes.join(",") !== inspected.who.scopes.join(",")) fail("E_FORBIDDEN", 403);
      // The actor and every pinned contributor must still be valid at the final
      // transaction boundary. Also refresh "current" historical-read/replay status
      // rather than suggesting a now-expired zero-write replay is newly authorized.
      if (writtenPin !== undefined || value.authorityStatus === "current") {
        const snapshot = await seatGate.meetingAuthority(inspected.bearer);
        if (writtenPin !== undefined && !meetingAuthorityMatches(writtenPin, snapshot)) fail("E_MEETING_AUTHORITY_STALE", 409);
        if (writtenPin === undefined && !meetingAuthorityMatches(observedPin, snapshot)) return { ...value, authorityStatus: "stale" };
      }
      return value;
    });
    return result;
  });
  // Match the same server-bound limits supplied to P1/task creation; never
  // take this value from the decision or a provider. No implicit wider cap.
  if (!Number.isSafeInteger(gate.limits.maxRequestLength) || gate.limits.maxRequestLength < 1)
    throw new TypeError("A bounded task request length is required");
  return createRoomMeetingThreads({ ...scope, runInRoom, now, enabled, authorityRequired: true,
    executionMaxRequestLength: gate.limits.maxRequestLength, ...(limits === undefined ? {} : { limits }) });
}
