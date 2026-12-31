// PostgreSQL store for Email OTP login, on the refresh store's transaction and
// teardown. One advisory lock per environment serialises it, as D1 serialises
// writes, so the counters and the one challenge per address cannot race.
// With sharedAdmission: true (default off) a send first takes the shared login
// gate of office-account-login-admission-pg.mjs, then this method's gate:
// shared first, in every transaction that takes both. Settle and claim take no
// shared lock and touch no shared row.

import { enterSharedGate, writeShared } from "./office-account-login-admission-pg.mjs";
import { primaryTransaction } from "./office-account-refresh-pg.mjs";

const GENERATIONS = "account_synthetic.account_email_generations";
const CHALLENGES = "account_synthetic.account_email_challenges";
const LIMITS = "account_synthetic.account_email_limits";
const GATE = "SELECT pg_advisory_xact_lock(hashtext('account_synthetic.email_otp'), hashtext($1))";
const CHALLENGE = `SELECT browser_hash, challenge_id, otp_hash, expires_at::text AS expires_at, ready::text AS ready,
    attempts::text AS attempts, consumed::text AS consumed
  FROM ${CHALLENGES} WHERE environment = $1 AND email = $2`;
const GENERATION = `SELECT challenge_id, prior_hash, expires_at::text AS expires_at, claimed::text AS claimed
  FROM ${GENERATIONS} WHERE environment = $1 AND browser_hash = $2`;
const USED = `SELECT count(*)::text AS total, count(*) FILTER (WHERE source = $4)::text AS source,
    count(*) FILTER (WHERE email = $5)::text AS email
  FROM ${LIMITS} WHERE environment = $1 AND window_id = $2::bigint AND action = $3`;
const SPEND = `INSERT INTO ${LIMITS} (environment, event_id, action, email, source, window_id)
  VALUES ($1, $2, $3, $4, $5, $6::bigint)`;
const PRUNE_LIMITS = `DELETE FROM ${LIMITS} WHERE environment = $1 AND window_id < $2::bigint`;
const PRUNE_GENERATIONS = `DELETE FROM ${GENERATIONS} WHERE environment = $1 AND expires_at <= $2::bigint`;
const PRUNE_CHALLENGES = `DELETE FROM ${CHALLENGES} WHERE environment = $1 AND expires_at <= $2::bigint`;
const PUT = `INSERT INTO ${CHALLENGES} (environment, email, browser_hash, challenge_id, otp_hash, expires_at)
  VALUES ($1, $2, $3, $4, $5, $6::bigint)
  ON CONFLICT (environment, email) DO UPDATE SET browser_hash = EXCLUDED.browser_hash,
    challenge_id = EXCLUDED.challenge_id, otp_hash = EXCLUDED.otp_hash, expires_at = EXCLUDED.expires_at,
    ready = false, attempts = 0, consumed = false`;
// An existing generation keeps its deadline.
const HOLD = `INSERT INTO ${GENERATIONS} (environment, browser_hash, challenge_id, prior_hash, expires_at)
  VALUES ($1, $2, $3, $4, $5::bigint)
  ON CONFLICT (environment, browser_hash) DO UPDATE SET challenge_id = EXCLUDED.challenge_id,
    prior_hash = EXCLUDED.prior_hash`;
const RELEASE = `UPDATE ${GENERATIONS} SET challenge_id = NULL, prior_hash = NULL
  WHERE environment = $1 AND browser_hash = $2 AND challenge_id = $3 AND NOT claimed`;
const READY = `UPDATE ${CHALLENGES} SET ready = true
  WHERE environment = $1 AND email = $2 AND challenge_id = $3 AND expires_at > $4::bigint`;
const WITHDRAW = `DELETE FROM ${CHALLENGES} WHERE environment = $1 AND email = $2 AND challenge_id = $3`;
const ATTEMPT = `UPDATE ${CHALLENGES} SET attempts = attempts + 1, consumed = $3::boolean
  WHERE environment = $1 AND email = $2 AND NOT consumed`;
const CLAIM = `UPDATE ${GENERATIONS} SET claimed = true
  WHERE environment = $1 AND browser_hash = $2 AND NOT claimed`;

const challengeOf = row => row && { browserHash: row.browser_hash, id: row.challenge_id, otpHash: row.otp_hash,
  expiresAt: Number(row.expires_at), ready: row.ready === "true", attempts: Number(row.attempts),
  consumed: row.consumed === "true" };
const generationOf = row => row && { challengeId: row.challenge_id, priorHash: row.prior_hash,
  expiresAt: Number(row.expires_at), claimed: row.claimed === "true" };

export function createPgAccountEmailStore({ pool, sharedAdmission = false } = {}) {
  if (typeof pool?.connect !== "function") throw new TypeError("An injected pool is required");
  if (typeof sharedAdmission !== "boolean") throw new TypeError("sharedAdmission must be a boolean");
  const written = async (run, sql, values) => {
    if ((await run(sql, values)).rowCount !== 1) throw new Error("Row was not written");
  };
  /** Reads what both operations judge, under the gate. */
  const seenBy = async (one, run, { environment, email, browserHash, source }, action) => {
    await run(GATE, [environment]);
    return {
      existing: challengeOf(await one(CHALLENGE, [environment, email])),
      generation: generationOf(await one(GENERATION, [environment, browserHash])),
      used: async window => {
        const row = await one(USED, [environment, window, action, source, email]);
        return { all: Number(row.total), source: Number(row.source), email: Number(row.email) };
      },
    };
  };

  return Object.freeze({
    send(request, decide) {
      const { environment, email, browserHash, source, signal } = request;
      return primaryTransaction(pool, signal, async ({ one, run }) => {
        // Shared gate first, then this method's gate.
        const shared = sharedAdmission ? await enterSharedGate({ one, run }, environment, browserHash) : undefined;
        const seen = await seenBy(one, run, request, "send");
        const out = await decide(shared ? { ...seen, shared } : seen);
        if (out.write === null) return out.value;
        if ((out.shared ?? null) !== null) {
          if (!shared || out.write !== "challenge") throw new Error("The shared admission does not fit this send");
          await writeShared({ run }, environment, browserHash, out.shared);
        } else if (shared && out.write === "challenge") throw new Error("The shared gate was not judged");
        await written(run, SPEND, [environment, out.eventId, "send", email, source, out.window]);
        await run(PRUNE_LIMITS, [environment, out.window]);
        if (out.write !== "challenge") return out.value;
        await written(run, PUT, [environment, email, browserHash, out.id, out.otpHash, out.expiresAt]);
        await written(run, HOLD, [environment, browserHash, out.id, out.priorHash, out.generationExpiresAt]);
        const old = out.supersededBrowser;
        if (old) await run(RELEASE, [environment, old.browserHash, old.id]);
        await run(PRUNE_CHALLENGES, [environment, out.at]);
        await run(PRUNE_GENERATIONS, [environment, out.at]);
        return out.value;
      });
    },
    settle({ environment, email, browserHash, id, signal }, decide) {
      return primaryTransaction(pool, signal, async ({ run }) => {
        await run(GATE, [environment]);
        const { delivered, at } = decide();
        if (delivered) await run(READY, [environment, email, id, at]);
        else {
          await run(WITHDRAW, [environment, email, id]);
          await run(RELEASE, [environment, browserHash, id]);
        }
      });
    },
    claim(request, decide) {
      const { environment, email, browserHash, source, signal } = request;
      return primaryTransaction(pool, signal, async ({ one, run }) => {
        const out = await decide(await seenBy(one, run, request, "verify"));
        if (out.write === null) return out.value;
        await written(run, SPEND, [environment, out.eventId, "verify", email, source, out.window]);
        if (out.write !== "budget") await written(run, ATTEMPT, [environment, email, String(out.write === "claim")]);
        if (out.write === "claim") await written(run, CLAIM, [environment, browserHash]);
        return out.value;
      });
    },
  });
}
