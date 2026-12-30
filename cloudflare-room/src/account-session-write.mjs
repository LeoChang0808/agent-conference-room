// The one D1 batch that signs an identity in, creating its account if it is new.
// New accounts pass two limits, checked in the same batch:
// - stock: live accounts that never had a membership, counted from the accounts
//   table itself, so accounts older than this quota are included;
// - window: the creation ledger, which approval or removal never shortens.
// An existing identity takes neither. Nothing here deletes or approves.

/** Explicit limits, or null. Only the local fixture has defaults. */
export function pendingPolicy(env, fixture) {
  const read = (value, fallback) => value === undefined && fixture ? fallback
    : typeof value === "string" && /^[1-9][0-9]{0,6}$/.test(value) ? Number(value) : null;
  const stock = read(env.ACCOUNT_PENDING_STOCK_LIMIT, 1000);
  const window = read(env.ACCOUNT_PENDING_WINDOW_LIMIT, 1000);
  const seconds = read(env.ACCOUNT_PENDING_WINDOW_SECONDS, 86_400);
  return stock === null || window === null || seconds === null ? null : { stock, window, windowMs: seconds * 1000 };
}

// Without a policy no count is below zero, so no account is created.
const CLOSED = { stock: 0, window: 0, windowMs: 0 };

/** True when a session was written. A refusal or failure writes nothing. */
export async function writeLoginSession(db, { environment, accountId, identity, login, tokenHash, csrfHash, at, policy }) {
  const limits = policy ?? CLOSED;
  // A prior session revoked by another completed transaction cannot be reused
  // to create a second session. Account, identity and session share one batch.
  const eligible = `EXISTS (
    SELECT 1 FROM account_google_logins WHERE environment = ? AND browser_hash = ? AND state_hash = ?
      AND expires_at > ? AND claimed = 1 AND session_hash IS NULL
  ) AND NOT EXISTS (
    SELECT 1 FROM account_sessions WHERE environment = ? AND token_hash = ? AND revoked_at IS NOT NULL
  )`;
  const existing = "SELECT account_id FROM account_identities WHERE environment = ? AND provider = ? AND issuer = ? AND subject = ?";
  const subject = [environment, identity.provider ?? "google", identity.issuer, identity.sub];
  const prior = [environment, login.prior_hash];
  const transaction = [environment, login.browser_hash, login.state_hash];
  const gate = [...transaction, at, ...prior];
  const results = await db.batch([
    db.prepare(`INSERT INTO accounts (environment, account_id)
      SELECT ?, ? WHERE ${eligible} AND NOT EXISTS (${existing})
        AND (SELECT COUNT(*) FROM accounts AS a WHERE a.environment = ? AND a.revoked_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM account_memberships AS m
            WHERE m.environment = a.environment AND m.account_id = a.account_id)) < ?
        AND (SELECT COUNT(*) FROM account_creations WHERE environment = ? AND created_at > ?) < ?`)
      .bind(environment, accountId, ...gate, ...subject, environment, limits.stock,
        environment, at - limits.windowMs, limits.window),
    db.prepare(`INSERT INTO account_creations (environment, account_id, created_at)
      SELECT environment, account_id, ? FROM accounts WHERE environment = ? AND account_id = ?`)
      .bind(at, environment, accountId),
    db.prepare(`INSERT INTO account_identities (environment, provider, issuer, subject, account_id)
      SELECT ?, ?, ?, ?, account_id FROM accounts WHERE environment = ? AND account_id = ?`)
      .bind(...subject, environment, accountId),
    db.prepare(`INSERT INTO account_sessions (environment, token_hash, account_id, csrf_hash, expires_at, idle_expires_at)
      SELECT ?, ?, a.account_id, ?, ?, ? FROM accounts AS a
      WHERE a.environment = ? AND a.revoked_at IS NULL AND a.account_id = (${existing}) AND ${eligible}`)
      .bind(environment, tokenHash, csrfHash, at + 43_200_000, at + 1_800_000, environment, ...subject, ...gate),
    db.prepare(`UPDATE account_sessions SET revoked_at = ?
      WHERE environment = ? AND token_hash = ? AND revoked_at IS NULL
        AND EXISTS (SELECT 1 FROM account_sessions WHERE environment = ? AND token_hash = ?)`)
      .bind(at, ...prior, environment, tokenHash),
    db.prepare(`UPDATE account_google_logins SET session_hash = ?, nonce = NULL, verifier = NULL
      WHERE environment = ? AND browser_hash = ? AND state_hash = ?
        AND EXISTS (SELECT 1 FROM account_sessions WHERE environment = ? AND token_hash = ?)`)
      .bind(tokenHash, ...transaction, environment, tokenHash),
  ]);
  return results[3].meta.changes === 1;
}
