// PostgreSQL store for sign-in, on the refresh store's transaction and teardown.
// One advisory lock per environment serialises sign-ins, so the admission counts
// and the proof ledger cannot race. Then, in the order refresh and logout use:
// session, then account.

import { primaryTransaction } from "./office-account-refresh-pg.mjs";

const table = name => "account_synthetic." + name;
const GATE = "SELECT pg_advisory_xact_lock(hashtext('account_synthetic.sign_in'), hashtext($1))";
const USED = `SELECT token_hash FROM ${table("account_sign_ins")}
  WHERE environment = $1 AND proof_hash = $2`;
const SESSION = `SELECT account_id, csrf_hash, expires_at::text AS expires_at, idle_expires_at::text AS idle_expires_at,
    revoked_at::text AS revoked_at
  FROM ${table("account_sessions")} WHERE environment = $1 AND token_hash = $2 FOR UPDATE`;
const IDENTITY = `SELECT account_id FROM ${table("account_identities")}
  WHERE environment = $1 AND provider = $2 AND issuer = $3 AND subject = $4`;
const ACCOUNT = `SELECT revoked_at::text AS revoked_at
  FROM ${table("accounts")} WHERE environment = $1 AND account_id = $2 FOR SHARE`;
// Live accounts that never had a membership, and the creation ledger.
const PENDING = `SELECT count(*)::text AS n FROM ${table("accounts")} AS a
  WHERE a.environment = $1 AND a.revoked_at IS NULL AND NOT EXISTS (
    SELECT 1 FROM ${table("account_memberships")} AS m
    WHERE m.environment = a.environment AND m.account_id = a.account_id)`;
const CREATED = `SELECT count(*)::text AS n FROM ${table("account_creations")}
  WHERE environment = $1 AND created_at > $2::bigint`;

const number = value => value === null ? null : Number(value);

export function createPgAccountSignInStore({ pool } = {}) {
  if (typeof pool?.connect !== "function") throw new TypeError("An injected pool is required");

  return Object.freeze({
    signIn({ environment, identity, proofHash, tokenHash, priorTokenHash, signal }, decide) {
      return primaryTransaction(pool, signal, async ({ one, run }) => {
        await run(GATE, [environment]);
        const used = await one(USED, [environment, proofHash]);
        // Replay: the session it made. Otherwise: the session being replaced.
        const locked = used ? tokenHash : priorTokenHash;
        const s = locked === null ? null : await one(SESSION, [environment, locked]);
        const found = await one(IDENTITY, [environment, identity.provider, identity.issuer, identity.subject]);
        const accountId = found ? found.account_id : null;
        const a = accountId === null ? null : await one(ACCOUNT, [environment, accountId]);
        const pending = used || accountId !== null ? null : Number((await one(PENDING, [environment])).n);
        const { value, write } = await decide({
          used: used && { tokenHash: used.token_hash },
          session: used && s ? { accountId: s.account_id, csrfHash: s.csrf_hash, expiresAt: number(s.expires_at),
            idleExpiresAt: number(s.idle_expires_at), revokedAt: number(s.revoked_at) } : null,
          priorRevoked: !used && s !== null && s.revoked_at !== null,
          accountId,
          account: a && { revokedAt: number(a.revoked_at) },
          pending,
        }, async since => Number((await one(CREATED, [environment, since])).n));
        if (write === null) return value;

        const insert = async (name, columns, values) => {
          const sql = `INSERT INTO ${table(name)} (environment, ${columns}) VALUES (${
            [environment, ...values].map((_, i) => "$" + (i + 1))})`;
          if ((await run(sql, [environment, ...values])).rowCount !== 1) throw new Error("Row was not written");
        };
        if (write.create) {
          await insert("accounts", "account_id", [write.accountId]);
          await insert("account_creations", "account_id, created_at", [write.accountId, write.at]);
          await insert("account_identities", "provider, issuer, subject, account_id",
            [identity.provider, identity.issuer, identity.subject, write.accountId]);
        }
        await insert("account_sessions", "token_hash, account_id, csrf_hash, expires_at, idle_expires_at",
          [tokenHash, write.accountId, write.csrfHash, write.expiresAt, write.idleExpiresAt]);
        await insert("account_sign_ins", "proof_hash, token_hash, account_id, proof_expires_at",
          [proofHash, tokenHash, write.accountId, write.proofExpiresAt]);
        // The session this browser held ends only when its replacement exists.
        if (priorTokenHash !== null) {
          await run(`UPDATE ${table("account_sessions")} SET revoked_at = $3::bigint
            WHERE environment = $1 AND token_hash = $2 AND revoked_at IS NULL`, [environment, priorTokenHash, write.at]);
        }
        return value;
      });
    },
  });
}
