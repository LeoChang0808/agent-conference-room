// PostgreSQL store for the Google login state, on the refresh store's
// transaction and teardown. Openings are serialised by one advisory lock per
// environment, so the admission window cannot be overrun; a browser's row is
// locked for claim and settle. With sharedAdmission: true (default off) an
// opening first takes the shared login gate of office-account-login-admission-pg.mjs,
// then this method's gate: shared first, in every transaction that takes both.

import { enterSharedGate, writeShared } from "./office-account-login-admission-pg.mjs";
import { primaryTransaction } from "./office-account-refresh-pg.mjs";

const LOGINS = "account_synthetic.account_oidc_logins";
const ADMISSIONS = "account_synthetic.account_oidc_admissions";
const GATE = "SELECT pg_advisory_xact_lock(hashtext('account_synthetic.oidc_open'), hashtext($1))";
const ROW = `SELECT state_hash, prior_hash, client_id, redirect_uri, nonce, verifier, expires_at::text AS expires_at,
    claimed::text AS claimed, consumed::text AS consumed
  FROM ${LOGINS} WHERE environment = $1 AND browser_hash = $2 FOR UPDATE`;
const COUNT = `SELECT count(*)::text AS n FROM ${ADMISSIONS} WHERE environment = $1 AND expires_at > $2::bigint`;
const ADMIT = `INSERT INTO ${ADMISSIONS} (environment, admission_id, expires_at) VALUES ($1, $2, $3::bigint)`;
// An existing row keeps its own deadline: reopening never extends a generation.
const OPEN = `INSERT INTO ${LOGINS}
    (environment, browser_hash, state_hash, prior_hash, client_id, redirect_uri, nonce, verifier, expires_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::bigint)
  ON CONFLICT (environment, browser_hash) DO UPDATE SET state_hash = EXCLUDED.state_hash,
    prior_hash = EXCLUDED.prior_hash, client_id = EXCLUDED.client_id, redirect_uri = EXCLUDED.redirect_uri,
    nonce = EXCLUDED.nonce, verifier = EXCLUDED.verifier`;
const ERASE_EXPIRED = `UPDATE ${LOGINS} SET nonce = NULL, verifier = NULL
  WHERE environment = $1 AND expires_at <= $2::bigint AND nonce IS NOT NULL`;
const DROP_LOGINS = `DELETE FROM ${LOGINS} WHERE environment = $1 AND expires_at <= $2::bigint`;
const DROP_ADMISSIONS = `DELETE FROM ${ADMISSIONS} WHERE environment = $1 AND expires_at <= $2::bigint`;
const ERASE = `UPDATE ${LOGINS} SET nonce = NULL, verifier = NULL WHERE environment = $1 AND browser_hash = $2`;
const CLAIM = `UPDATE ${LOGINS} SET claimed = true, nonce = NULL, verifier = NULL
  WHERE environment = $1 AND browser_hash = $2 AND NOT claimed`;
const CONSUME = `UPDATE ${LOGINS} SET consumed = true
  WHERE environment = $1 AND browser_hash = $2 AND state_hash = $3 AND claimed AND NOT consumed`;
const RELEASE = `UPDATE ${LOGINS} SET state_hash = NULL, prior_hash = NULL, client_id = NULL, redirect_uri = NULL,
    claimed = false
  WHERE environment = $1 AND browser_hash = $2 AND state_hash = $3 AND NOT consumed`;

const view = row => row && { stateHash: row.state_hash, priorHash: row.prior_hash, clientId: row.client_id,
  redirectUri: row.redirect_uri, nonce: row.nonce, verifier: row.verifier, expiresAt: Number(row.expires_at),
  claimed: row.claimed === "true", consumed: row.consumed === "true" };

export function createPgAccountOidcStore({ pool, sharedAdmission = false } = {}) {
  if (typeof pool?.connect !== "function") throw new TypeError("An injected pool is required");
  if (typeof sharedAdmission !== "boolean") throw new TypeError("sharedAdmission must be a boolean");
  const written = async (run, sql, values) => {
    if ((await run(sql, values)).rowCount !== 1) throw new Error("Row was not written");
  };

  return Object.freeze({
    open({ environment, browserHash, signal }, decide) {
      return primaryTransaction(pool, signal, async ({ one, run }) => {
        // Shared gate first, then this method's gate.
        const shared = sharedAdmission ? await enterSharedGate({ one, run }, environment, browserHash) : undefined;
        await run(GATE, [environment]);
        const row = view(await one(ROW, [environment, browserHash]));
        const { value, write } = await decide(row, async at => Number((await one(COUNT, [environment, at])).n), shared);
        if (write === null) return value;
        if ((write.shared ?? null) !== null) {
          if (!shared) throw new Error("No shared gate was taken");
          await writeShared({ run }, environment, browserHash, write.shared);
        } else if (shared) throw new Error("The shared gate was not judged");
        await written(run, ADMIT, [environment, write.admissionId, write.expiresAt]);
        await written(run, OPEN, [environment, browserHash, write.stateHash, write.priorHash, write.clientId,
          write.redirectUri, write.nonce, write.verifier, write.expiresAt]);
        // Cleanup rides on admitted writes, so a refusal changes nothing.
        await run(ERASE_EXPIRED, [environment, write.at]);
        await run(DROP_LOGINS, [environment, write.staleBefore]);
        await run(DROP_ADMISSIONS, [environment, write.staleBefore]);
        return value;
      });
    },
    claim({ environment, browserHash, signal }, decide) {
      return primaryTransaction(pool, signal, async ({ one, run }) => {
        const { value, write } = decide(view(await one(ROW, [environment, browserHash])));
        if (write === "claim") await written(run, CLAIM, [environment, browserHash]);
        if (write === "erase") await run(ERASE, [environment, browserHash]);
        return value;
      });
    },
    settle({ environment, browserHash, stateHash, signal }, decide) {
      return primaryTransaction(pool, signal, async ({ one, run }) => {
        const row = view(await one(ROW, [environment, browserHash]));
        // Only the generation this request claimed is judged or changed.
        const { value, write } = decide(row && row.stateHash === stateHash ? row : null);
        if (write === "consume") await written(run, CONSUME, [environment, browserHash, stateHash]);
        if (write === "release") await run(RELEASE, [environment, browserHash, stateHash]);
        return value;
      });
    },
    purge({ environment, signal }, decide) {
      return primaryTransaction(pool, signal, async ({ run }) => {
        const { at, staleBefore } = decide();
        await run(ERASE_EXPIRED, [environment, at]);
        await run(DROP_LOGINS, [environment, staleBefore]);
        await run(DROP_ADMISSIONS, [environment, staleBefore]);
      });
    },
  });
}
