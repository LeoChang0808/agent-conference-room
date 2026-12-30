// The approved workspace read and the only place that moves a session's idle
// deadline. Both run in one D1 batch; the update re-checks everything itself.
export const IDLE_MS = 1_800_000;
/** Skip writes that would gain less than this. A fixture value, not approved. */
export const IDLE_REFRESH_MS = 300_000;

export const ACTIVE_SESSION = `
  SELECT s.environment, s.account_id, s.token_hash
  FROM account_sessions AS s
  JOIN accounts AS a
    ON a.environment = s.environment AND a.account_id = s.account_id
  WHERE s.environment = ? AND s.token_hash = ?
    AND s.revoked_at IS NULL AND a.revoked_at IS NULL
    AND s.expires_at > ? AND s.idle_expires_at > ?
`;

const WORKSPACE = `
  WITH active AS (${ACTIVE_SESSION}),
  approved AS (
    SELECT m.environment, m.account_id, p.office_id, p.room_id, p.title, p.status, p.revision
    FROM account_memberships AS m
    JOIN account_workspace_mappings AS w
      ON w.environment = m.environment AND w.office_id = m.office_id
    JOIN account_room_projections AS p
      ON p.environment = w.environment AND p.office_id = w.office_id AND p.room_id = w.room_id
    WHERE m.revoked_at IS NULL AND p.synthetic = 1
      AND (? IS NULL OR p.office_id = ?) AND (? IS NULL OR p.room_id = ?)
  )
  SELECT p.office_id, p.room_id, p.title, p.status, p.revision
  FROM active AS a
  LEFT JOIN approved AS p ON p.environment = a.environment AND p.account_id = a.account_id
  ORDER BY p.office_id, p.room_id
  LIMIT 1
`;

// The deadline only moves forward and never passes expires_at. The last step up
// to expires_at is written even when it is smaller than the throttle.
const EXTEND = `
  UPDATE account_sessions
  SET idle_expires_at = MIN(?, expires_at)
  WHERE environment = ? AND token_hash = ? AND revoked_at IS NULL
    AND expires_at > ? AND idle_expires_at > ?
    AND idle_expires_at < MIN(?, expires_at)
    AND (MIN(?, expires_at) - idle_expires_at >= ? OR MIN(?, expires_at) = expires_at)
    AND EXISTS (SELECT 1 FROM (${WORKSPACE}) WHERE room_id IS NOT NULL)
`;

/**
 * null: no active session. A row without room_id: signed in, not approved.
 * `extend` is false for a request that will be refused whatever it reads.
 */
export async function readWorkspace(db, { environment, tokenHash, at, officeId, roomId, extend }) {
  const session = [environment, tokenHash, at, at];
  const read = [...session, officeId, officeId, roomId, roomId];
  const select = db.prepare(WORKSPACE).bind(...read);
  if (!extend) return select.first();
  const next = at + IDLE_MS;
  const results = await db.batch([
    db.prepare(EXTEND).bind(next, ...session, next, next, IDLE_REFRESH_MS, next, ...read),
    select,
  ]);
  return results[1].results[0] ?? null;
}
