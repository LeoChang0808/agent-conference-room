// PostgreSQL store for the shared login admission, on the refresh store's
// transaction and teardown. Every admission of every method is serialised by
// one advisory lock per environment, so the shared window cannot be overrun.
//
// Lock order: this shared gate FIRST, then the method's own gate
// (account_synthetic.oidc_open or account_synthetic.email_otp), then rows. A
// method lock is never held while waiting for this gate: the Google open and
// Email send stores take it first through enterSharedGate, and every other
// method transaction (claim, settle, purge) touches no shared row and takes no
// shared lock. Shared rows are only removed under this gate.

import { primaryTransaction } from "./office-account-refresh-pg.mjs";

const ADMISSIONS = "account_synthetic.account_login_admissions";
const GENERATIONS = "account_synthetic.account_login_generations";
export const ADMISSION_GATE = "SELECT pg_advisory_xact_lock(hashtext('account_synthetic.login_admission'), hashtext($1))";
const ROW = `SELECT method, expires_at::text AS expires_at FROM ${GENERATIONS}
  WHERE environment = $1 AND browser_hash = $2 FOR UPDATE`;
const COUNT = `SELECT count(*)::text AS n FROM ${ADMISSIONS} WHERE environment = $1 AND expires_at > $2::bigint`;
const ADMIT = `INSERT INTO ${ADMISSIONS} (environment, admission_id, method, browser_hash, expires_at)
  VALUES ($1, $2, $3, $4, $5::bigint)`;
// The guard repeats the rule: a live generation keeps its method and is never extended.
const BIND = `INSERT INTO ${GENERATIONS} AS g (environment, browser_hash, method, expires_at)
  VALUES ($1, $2, $3, $4::bigint)
  ON CONFLICT (environment, browser_hash) DO UPDATE SET method = EXCLUDED.method, expires_at = EXCLUDED.expires_at
  WHERE g.expires_at <= $5::bigint OR (g.method = EXCLUDED.method AND EXCLUDED.expires_at <= g.expires_at)`;
const DROP_ADMISSIONS = `DELETE FROM ${ADMISSIONS} WHERE environment = $1 AND expires_at <= $2::bigint`;
const DROP_GENERATIONS = `DELETE FROM ${GENERATIONS} WHERE environment = $1 AND expires_at <= $2::bigint`;

const written = async (run, sql, values) => {
  if ((await run(sql, values)).rowCount !== 1) throw new Error("Row was not written");
};

/**
 * Inside an open transaction, before any other lock: takes the shared gate and
 * reads the browser's generation. countSince counts live slots of both methods.
 */
export async function enterSharedGate({ one, run }, environment, browserHash) {
  await run(ADMISSION_GATE, [environment]);
  const row = await one(ROW, [environment, browserHash]);
  return Object.freeze({
    generation: row && { method: row.method, expiresAt: Number(row.expires_at) },
    countSince: async at => Number((await one(COUNT, [environment, at])).n),
  });
}

/** Writes an admission decided under the gate entered in the same transaction. */
export async function writeShared({ run }, environment, browserHash, write) {
  // A duplicate admission id violates the primary key and nothing is committed.
  await written(run, ADMIT, [environment, write.admissionId, write.method, browserHash, write.slotExpiresAt]);
  await written(run, BIND, [environment, browserHash, write.method, write.expiresAt, write.at]);
  // Cleanup rides on admitted writes, so a refusal changes nothing.
  await run(DROP_ADMISSIONS, [environment, write.staleBefore]);
  await run(DROP_GENERATIONS, [environment, write.staleBefore]);
}

export function createPgAccountLoginAdmissionStore({ pool } = {}) {
  if (typeof pool?.connect !== "function") throw new TypeError("An injected pool is required");

  return Object.freeze({
    admit({ environment, browserHash, signal }, decide) {
      return primaryTransaction(pool, signal, async tx => {
        const { generation, countSince } = await enterSharedGate(tx, environment, browserHash);
        const { value, write } = await decide(generation, countSince);
        if (write !== null) await writeShared(tx, environment, browserHash, write);
        return value;
      });
    },
    purge({ environment, signal }, decide) {
      return primaryTransaction(pool, signal, async ({ run }) => {
        // Shared rows are only removed under the shared gate.
        await run(ADMISSION_GATE, [environment]);
        const { staleBefore } = decide();
        await run(DROP_ADMISSIONS, [environment, staleBefore]);
        await run(DROP_GENERATIONS, [environment, staleBefore]);
      });
    },
  });
}
