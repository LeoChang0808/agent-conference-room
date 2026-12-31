// PostgreSQL store for the account session refresh. READ COMMITTED with row
// locks: a change to a locked row waits for this commit, and a change that
// committed first is what the locking read returns.
//
// Lock order, for every future writer too: session, account, membership,
// mapping, room.

const SETUP = [
  "BEGIN ISOLATION LEVEL READ COMMITTED",
  "SET LOCAL synchronous_commit = on",
  "SET LOCAL statement_timeout = '2s'",
  "SET LOCAL lock_timeout = '2s'",
  "SET LOCAL idle_in_transaction_session_timeout = '5s'",
];
const PRIMARY = "SELECT pg_catalog.pg_is_in_recovery()::text AS standby";
const SESSION = `SELECT account_id, expires_at::text AS expires_at, idle_expires_at::text AS idle_expires_at,
    revoked_at::text AS revoked_at
  FROM account_synthetic.account_sessions WHERE environment = $1 AND token_hash = $2 FOR UPDATE`;
const ACCOUNT = `SELECT revoked_at::text AS revoked_at
  FROM account_synthetic.accounts WHERE environment = $1 AND account_id = $2 FOR SHARE`;
const MEMBERSHIP = `SELECT role, revoked_at::text AS revoked_at
  FROM account_synthetic.account_memberships
  WHERE environment = $1 AND office_id = $2 AND account_id = $3 FOR SHARE`;
const MAPPING = `SELECT room_id
  FROM account_synthetic.account_workspace_mappings WHERE environment = $1 AND office_id = $2 FOR SHARE`;
const ROOM = `SELECT title, status, revision::text AS revision, synthetic::text AS synthetic
  FROM account_synthetic.account_room_projections
  WHERE environment = $1 AND office_id = $2 AND room_id = $3 FOR SHARE`;
// The guards repeat the rule: never a revoked row, only forward, never past expiry.
const EXTEND = `UPDATE account_synthetic.account_sessions SET idle_expires_at = $3::bigint
  WHERE environment = $1 AND token_hash = $2 AND revoked_at IS NULL
    AND idle_expires_at < $3::bigint AND $3::bigint <= expires_at`;

const number = value => value === null ? null : Number(value);

/**
 * Runs work({ one, run }) in one locked transaction on the primary and returns
 * its value only after a real COMMIT. Shared by the account write stores.
 */
export async function primaryTransaction(pool, signal, work) {
  const client = await pool.connect();
  let destroy = false;
  const lost = () => { destroy = true; };
  client.on?.("error", lost);
  // Once the caller has given up, nothing more is written or committed.
  const run = async (sql, values) => {
    if (signal?.aborted) throw new Error("Account write abandoned");
    return client.query(sql, values);
  };
  const one = async (sql, values) => (await run(sql, values)).rows[0] ?? null;
  try {
    for (const statement of SETUP) await run(statement);
    if ((await one(PRIMARY)).standby !== "false") throw new Error("Not the primary");
    const value = await work({ one, run });
    // An aborted transaction answers ROLLBACK here, without an error. A lost
    // connection leaves the outcome unknown. Neither returns the answer, and
    // nothing is retried.
    if ((await run("COMMIT")).command !== "COMMIT") throw new Error("Not committed");
    return value;
  } catch (error) {
    // Closing the connection rolls an open transaction back.
    destroy = true;
    throw error;
  } finally {
    if (!destroy) client.off?.("error", lost);
    client.release(destroy);
  }
}

export function createPgAccountRefreshStore({ pool } = {}) {
  if (typeof pool?.connect !== "function") throw new TypeError("An injected pool is required");

  return Object.freeze({
    transact({ environment, tokenHash, officeId, roomId, signal }, decide) {
      return primaryTransaction(pool, signal, async ({ one, run }) => {
        const s = await one(SESSION, [environment, tokenHash]);
        const a = s && await one(ACCOUNT, [environment, s.account_id]);
        const m = s && officeId !== null ? await one(MEMBERSHIP, [environment, officeId, s.account_id]) : null;
        const w = m && await one(MAPPING, [environment, officeId]);
        const p = w && roomId !== null ? await one(ROOM, [environment, officeId, roomId]) : null;
        const { value, idleExpiresAt } = decide({
          session: s && { accountId: s.account_id, expiresAt: number(s.expires_at),
            idleExpiresAt: number(s.idle_expires_at), revokedAt: number(s.revoked_at) },
          account: a && { revokedAt: number(a.revoked_at) },
          membership: m && { role: m.role, revokedAt: number(m.revoked_at) },
          mappedRoomId: w ? w.room_id : null,
          room: p && { title: p.title, status: p.status, revision: number(p.revision), synthetic: number(p.synthetic) },
        });
        if (idleExpiresAt !== null && (await run(EXTEND, [environment, tokenHash, idleExpiresAt])).rowCount !== 1) {
          throw new Error("Idle deadline was not written");
        }
        return value;
      });
    },
  });
}
