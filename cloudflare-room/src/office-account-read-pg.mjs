// PostgreSQL snapshot source for the account read repository. One statement in a
// read only transaction, so all rows come from the same snapshot. The pool is
// injected (node-postgres shape); nothing here reads a connection string.

// Every join is on the full key, starting from the one session row. The outer
// SELECT always returns one row, so a standby is detected without a session.
// The optional task board reads, in the same statement, at most limit + 1 task
// and event records of the one room whose meeting row passed every owner gate
// above (r.value is NULL otherwise). No other record kind is selected.
const boardSql = (kind, order, limit) => `CASE WHEN r.value IS NULL THEN NULL ELSE (
    SELECT coalesce(json_agg(json_build_object('record', b.record, 'envelope', b.value) ORDER BY ${order}), '[]'::json)::text
    FROM (SELECT x.record, x.value FROM office_synthetic.room_records AS x
      WHERE x.environment = r.environment AND x.office_id = r.office_id AND x.room_id = r.room_id
        AND x.record ~ '${kind === "task" ? "^task:[A-Za-z0-9][A-Za-z0-9._-]*$" : "^event:[1-9][0-9]{0,15}$"}'
      ORDER BY ${order.replaceAll("b.", "x.")} LIMIT ${limit + 1}) AS b) END`;
const snapshotSql = (meeting, board = null) => `
  SELECT pg_catalog.pg_is_in_recovery()::text AS standby,
    s.account_id, s.expires_at::text AS expires_at, s.idle_expires_at::text AS idle_expires_at,
    s.revoked_at::text AS session_revoked_at,
    a.account_id AS live_account_id, a.revoked_at::text AS account_revoked_at,
    m.role, m.revoked_at::text AS membership_revoked_at,
    w.room_id AS mapped_room_id,
    p.title, p.status, p.revision::text AS revision, p.synthetic::text AS synthetic${meeting ? ", r.value::text AS meeting_record" : ""}${board ? `,
    ${boardSql("task", "b.record", board.tasks)} AS task_records,
    ${boardSql("event", "length(b.record) DESC, b.record DESC", board.events)} AS event_records` : ""}
  FROM (SELECT 1) AS one
  LEFT JOIN account_synthetic.account_sessions AS s
    ON s.environment = $1::text AND s.token_hash = $2::text
  LEFT JOIN account_synthetic.accounts AS a
    ON a.environment = s.environment AND a.account_id = s.account_id
  LEFT JOIN account_synthetic.account_memberships AS m
    ON m.environment = s.environment AND m.office_id = $3::text AND m.account_id = s.account_id
  LEFT JOIN account_synthetic.account_workspace_mappings AS w
    ON w.environment = m.environment AND w.office_id = m.office_id
  LEFT JOIN account_synthetic.account_room_projections AS p
    ON p.environment = w.environment AND p.office_id = w.office_id AND p.room_id = $4::text
  ${meeting ? `LEFT JOIN office_synthetic.room_records AS r
    ON r.environment = p.environment AND r.office_id = p.office_id AND r.room_id = p.room_id
    AND r.record = 'meeting-state' AND w.room_id = p.room_id AND p.synthetic = 1
    AND m.role = 'owner' AND m.revoked_at IS NULL
    AND a.account_id IS NOT NULL AND a.revoked_at IS NULL AND s.revoked_at IS NULL
    AND s.expires_at > $5::bigint AND s.idle_expires_at > $5::bigint
    AND pg_catalog.pg_is_in_recovery() IS FALSE` : ""}
`;

const SETUP = [
  "BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY",
  "SET LOCAL statement_timeout = '2s'",
  "SET LOCAL lock_timeout = '2s'",
];

const number = value => value === null ? null : Number(value);

export const createPgAccountReadSource = options => createReadSource(options, false);
// `board` ({ tasks, events } limits) is off unless the explicit synthetic Test
// runtime asks for it; without it the statement is exactly the meeting read.
export const createPgAccountMeetingReadSource = ({ board, ...options } = {}) => createReadSource(options, true, board);

function createReadSource({ pool } = {}, meeting, board = null) {
  if (typeof pool?.connect !== "function") throw new TypeError("An injected pool is required");
  if (board !== null && board !== undefined && !(Number.isSafeInteger(board.tasks) && board.tasks >= 1 && board.tasks <= 20 &&
      Number.isSafeInteger(board.events) && board.events >= 1 && board.events <= 50)) {
    throw new TypeError("Task board limits are 1 to 20 tasks and 1 to 50 events");
  }
  const sql = snapshotSql(meeting, board ?? null);

  return Object.freeze({
    async read({ environment, tokenHash, officeId, roomId, at, signal }) {
      const client = await pool.connect();
      let destroy = false;
      const lost = () => { destroy = true; };
      client.on?.("error", lost);
      try {
        if (signal?.aborted) throw new Error("Account read abandoned");
        for (const statement of SETUP) await client.query(statement);
        const params = [environment, tokenHash, officeId, roomId];
        if (meeting) params.push(at);
        const { rows } = await client.query(sql, params);
        await client.query("ROLLBACK");
        const row = rows.length === 1 ? rows[0] : null;
        // A standby may lag behind a revocation; authorization reads the primary.
        if (destroy || signal?.aborted || row === null || row.standby !== "false") throw new Error("Not an authoritative read");
        return {
          ...(meeting ? { meetingRecord: row.meeting_record } : {}),
          ...(board ? { taskRecords: row.task_records, eventRecords: row.event_records } : {}),
          session: row.account_id === null ? null : { accountId: row.account_id, expiresAt: number(row.expires_at),
            idleExpiresAt: number(row.idle_expires_at), revokedAt: number(row.session_revoked_at) },
          account: row.live_account_id === null ? null : { revokedAt: number(row.account_revoked_at) },
          membership: row.role === null ? null : { role: row.role, revokedAt: number(row.membership_revoked_at) },
          mappedRoomId: row.mapped_room_id,
          room: row.title === null ? null : { title: row.title, status: row.status,
            revision: number(row.revision), synthetic: number(row.synthetic) },
        };
      } catch (error) {
        // The transaction state is unknown; the connection is not reused.
        destroy = true;
        throw error;
      } finally {
        // node-postgres can still emit "error" after a destroying release, so a
        // client that is thrown away keeps its listener.
        if (!destroy) client.off?.("error", lost);
        client.release(destroy);
      }
    },
  });
}
