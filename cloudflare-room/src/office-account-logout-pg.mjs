// PostgreSQL store for logout: the refresh store's transaction, teardown and lock
// order (session, then account). It can write only the named session's row.

import { primaryTransaction } from "./office-account-refresh-pg.mjs";

const SESSION = `SELECT account_id, csrf_hash, expires_at::text AS expires_at, idle_expires_at::text AS idle_expires_at,
    revoked_at::text AS revoked_at
  FROM account_synthetic.account_sessions WHERE environment = $1 AND token_hash = $2 FOR UPDATE`;
const ACCOUNT = `SELECT revoked_at::text AS revoked_at
  FROM account_synthetic.accounts WHERE environment = $1 AND account_id = $2 FOR SHARE`;
// Never overwrites an earlier revocation, and never clears one.
const REVOKE = `UPDATE account_synthetic.account_sessions SET revoked_at = $3::bigint
  WHERE environment = $1 AND token_hash = $2 AND revoked_at IS NULL`;

const number = value => value === null ? null : Number(value);

export function createPgAccountLogoutStore({ pool } = {}) {
  if (typeof pool?.connect !== "function") throw new TypeError("An injected pool is required");

  return Object.freeze({
    revoke({ environment, tokenHash, signal }, decide) {
      return primaryTransaction(pool, signal, async ({ one, run }) => {
        const s = await one(SESSION, [environment, tokenHash]);
        const a = s && await one(ACCOUNT, [environment, s.account_id]);
        const { value, revokeAt } = decide({
          session: s && { accountId: s.account_id, expiresAt: number(s.expires_at),
            idleExpiresAt: number(s.idle_expires_at), revokedAt: number(s.revoked_at) },
          account: a && { revokedAt: number(a.revoked_at) },
          csrfHash: s ? s.csrf_hash : null,
        });
        if (revokeAt !== null && (await run(REVOKE, [environment, tokenHash, revokeAt])).rowCount !== 1) {
          throw new Error("Session was not revoked");
        }
        return value;
      });
    },
  });
}
