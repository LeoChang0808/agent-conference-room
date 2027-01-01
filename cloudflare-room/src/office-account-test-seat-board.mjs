// Owner read of the server-bound real-seat Test room's task board, through the
// existing Account session cookie and office membership. Default off, read
// only, imported by no Worker; the server mounts it with one explicit option.
//
// One read-only statement decides and reads at once: a live session and
// account, an unrevoked owner membership in the server's Account office, and the
// one binding row that ties that office to exactly this real-seat office and
// room (schema/office-account-test-seat-board-postgres.sql). Only then are the
// room's task: and event: records selected, at most limit + 1 of each. Every
// refusal, a member or viewer, another office or room, an expired or revoked
// session, a seat bearer presented as a cookie, a standby, a damaged record or
// a slow store, is the same opaque { available: false }.
//
// The records pass the existing allowlist projection, which keeps no grant
// reference, inbox, cursor, audit, idempotency or credential record. The output
// names the real-seat Test namespace and makes no synthetic claim.

import { liveSession, monotonicClock } from "./office-account-read.mjs";
import { withinDeadline } from "./office-account-refresh.mjs";
import { projectTaskBoard, TASK_BOARD_LIMITS } from "./office-account-task-board.mjs";

const UNKNOWN = Object.freeze({ available: false });
export const TEST_SEAT_OFFICE = /^office-test-[A-Za-z0-9][A-Za-z0-9._-]{0,115}$/;
export const TEST_SEAT_ROOM = /^room-test-[A-Za-z0-9][A-Za-z0-9._-]{0,117}$/;
const OFFICE = TEST_SEAT_OFFICE, ROOM = TEST_SEAT_ROOM;
const records = (kind, order, limit) => `CASE WHEN t.room_id IS NULL THEN NULL ELSE (
    SELECT coalesce(json_agg(json_build_object('record', b.record, 'envelope', b.value) ORDER BY ${order}), '[]'::json)::text
    FROM (SELECT x.record, x.value FROM office_synthetic.room_records AS x
      WHERE x.environment = t.environment AND x.office_id = t.office_id AND x.room_id = t.room_id
        AND x.record ~ '${kind === "task" ? "^task:[A-Za-z0-9][A-Za-z0-9._-]*$" : "^event:[1-9][0-9]{0,15}$"}'
      ORDER BY ${order.replaceAll("b.", "x.")} LIMIT ${limit + 1}) AS b) END`;
// $1 environment, $2 session digest, $3 Account office, $4 real-seat office, $5 real-seat room, $6 time.
const SQL = `
  SELECT pg_catalog.pg_is_in_recovery()::text AS standby,
    s.account_id, s.expires_at::text AS expires_at, s.idle_expires_at::text AS idle_expires_at,
    s.revoked_at::text AS session_revoked_at, a.account_id AS live_account_id, a.revoked_at::text AS account_revoked_at,
    t.room_id AS bound_room_id,
    ${records("task", "b.record", TASK_BOARD_LIMITS.tasks)} AS task_records,
    ${records("event", "length(b.record) DESC, b.record DESC", TASK_BOARD_LIMITS.events)} AS event_records
  FROM (SELECT 1) AS one
  LEFT JOIN account_synthetic.account_sessions AS s
    ON s.environment = $1::text AND s.token_hash = $2::text
  LEFT JOIN account_synthetic.accounts AS a
    ON a.environment = s.environment AND a.account_id = s.account_id
  LEFT JOIN account_synthetic.account_memberships AS m
    ON m.environment = s.environment AND m.office_id = $3::text AND m.account_id = s.account_id
  LEFT JOIN account_synthetic.account_test_seat_rooms AS t
    ON t.environment = m.environment AND t.account_office_id = m.office_id
    AND t.office_id = $4::text AND t.room_id = $5::text
    AND m.role = 'owner' AND m.revoked_at IS NULL
    AND a.account_id IS NOT NULL AND a.revoked_at IS NULL AND s.revoked_at IS NULL
    AND s.expires_at > $6::bigint AND s.idle_expires_at > $6::bigint
    AND pg_catalog.pg_is_in_recovery() IS FALSE
`;
const SETUP = ["BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY", "SET LOCAL statement_timeout = '2s'", "SET LOCAL lock_timeout = '2s'"];
const number = value => value === null ? null : Number(value);
const fixed = (value, pattern) => typeof value === "string" && pattern.test(value);

/** The owner projection: the allowlisted board, labelled as the real-seat Test namespace. */
export function projectTestSeatBoard({ taskRows, eventRows, scope, meetingTasks = false }) {
  const { tasks, events, truncated } = projectTaskBoard({ taskRows, eventRows, scope, meetingTasks });
  return { environment: "test", namespace: "test-seat", tasks, events, truncated };
}

// `meetingTasks` (N7-WORK, default false) lets the projection open meeting-linked v2 task records through the room codec's
// explicit opt-in and show their link; the statement, the owner checks and the records it may select are unchanged.
export function createPgTestSeatBoardReader({ pool, environment, accountOfficeId, officeId, roomId, now, timeoutMs = 3000,
  enabled = false, meetingTasks = false } = {}) {
  if (typeof pool?.connect !== "function" || environment !== "test" || typeof accountOfficeId !== "string" ||
    accountOfficeId.length < 1 || accountOfficeId.length > 200 || !accountOfficeId.isWellFormed() || accountOfficeId.includes("\0") ||
    !fixed(officeId, OFFICE) || !fixed(roomId, ROOM) || typeof now !== "function" ||
    !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000 || typeof meetingTasks !== "boolean") {
    throw new TypeError("A pool, the server's Account office, a real-seat Test room and a clock are required");
  }
  const clock = monotonicClock(now);
  const scope = Object.freeze({ environment, accountOfficeId, officeId, roomId });
  const roomScope = Object.freeze({ environment, officeId, roomId });

  async function query(tokenHash, at, signal) {
    const client = await pool.connect();
    let destroy = false;
    const lost = () => { destroy = true; };
    client.on?.("error", lost);
    try {
      if (signal.aborted) throw new Error("abandoned");
      for (const statement of SETUP) await client.query(statement);
      const { rows } = await client.query(SQL, [environment, tokenHash, accountOfficeId, officeId, roomId, at]);
      await client.query("ROLLBACK");
      if (destroy || signal.aborted || rows.length !== 1 || rows[0].standby !== "false") throw new Error("Not an authoritative read");
      return rows[0];
    } catch (error) {
      destroy = true;
      throw error;
    } finally {
      if (!destroy) client.off?.("error", lost);
      client.release(destroy);
    }
  }

  return Object.freeze({
    scope,
    async read(tokenHash) {
      if (enabled !== true || typeof tokenHash !== "string" || !/^[0-9a-f]{64}$/.test(tokenHash)) return UNKNOWN;
      try {
        return await withinDeadline(timeoutMs, async signal => {
          const row = await query(tokenHash, clock(), signal);
          const checkedAt = clock();
          const snapshot = {
            session: row.account_id === null ? null : { expiresAt: number(row.expires_at), idleExpiresAt: number(row.idle_expires_at),
              revokedAt: number(row.session_revoked_at) },
            account: row.live_account_id === null ? null : { revokedAt: number(row.account_revoked_at) },
          };
          // The statement already required all of this; it is checked again at the later clock reading.
          if (signal.aborted || row.bound_room_id !== roomId || !liveSession(snapshot, checkedAt) ||
            typeof row.task_records !== "string" || typeof row.event_records !== "string") return UNKNOWN;
          return { available: true, board: projectTestSeatBoard({ taskRows: row.task_records, eventRows: row.event_records,
            scope: roomScope, meetingTasks }) };
        });
      } catch {
        return UNKNOWN;
      }
    },
  });
}
