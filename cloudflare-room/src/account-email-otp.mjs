// Account runtime OTP storage. Delivery is injected by a local test entry only.
const PURPOSE = "login";
export const WINDOW_MS = 300_000;
const CHALLENGE_MS = 120_000;
const SOURCE = "local-fixture";
const SHA = new TextEncoder();

export function canonicalEmail(value) {
  if (typeof value !== "string") return null;
  const address = value.trim();
  const parts = address.length <= 254 && /^([A-Za-z0-9._+-]+)@((?:[A-Za-z0-9-]+\.)+invalid)$/i.exec(address);
  return parts ? parts[1] + "@" + parts[2].toLowerCase() : null;
}

export function otp() {
  const value = new Uint32Array(1);
  do crypto.getRandomValues(value); while (value[0] >= 4_200_000_000);
  return String(value[0] % 100_000_000).padStart(8, "0");
}

async function mac(key, environment, email, id, code) {
  const plaintext = SHA.encode(JSON.stringify([environment, PURPOSE, email, id, code]));
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, plaintext));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

export function limit(db, environment, email, action, event, window) {
  const caps = action === "send" ? [3, 12, 30] : [8, 30, 100];
  return db.prepare(`INSERT INTO account_email_limits
    SELECT ?, ?, ?, ?, ?, ? WHERE (
      SELECT COUNT(*) < ? AND COALESCE(SUM(source = ?), 0) < ?
        AND COALESCE(SUM(email = ?), 0) < ?
      FROM account_email_limits WHERE environment = ? AND window = ? AND action = ?
    )`).bind(environment, event, action, email, SOURCE, window, caps[2], SOURCE, caps[1], email, caps[0],
    environment, window, action);
}

export const BUDGET = "EXISTS (SELECT 1 FROM account_email_limits WHERE environment = ? AND event_id = ?)";
const GENERATION = `EXISTS (SELECT 1 FROM account_google_logins
  WHERE environment = ? AND browser_hash = ? AND state_hash IS ? AND session_hash IS NULL
    AND claimed = 0 AND expires_at > ?)`;

export function createEmailOtp({ deliver, secret, environment }) {
  if (typeof deliver !== "function" || typeof secret !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(secret)) {
    throw new TypeError("Local Email sink and fixture key required");
  }
  const key = () => crypto.subtle.importKey("raw", SHA.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);

  async function send(db, browser, prior, email) {
    const at = Date.now(), window = Math.floor(at / WINDOW_MS);
    const id = crypto.randomUUID();
    const existing = await db.prepare("SELECT challenge_id, otp_hash, browser_hash FROM account_email_challenges WHERE environment = ? AND email = ?")
      .bind(environment, email).first();
    const signingKey = await key();
    let code;
    do code = otp(); while (existing && await mac(signingKey, environment, email, existing.challenge_id, code) === existing.otp_hash);
    const seal = await mac(signingKey, environment, email, id, code);
    const previous = existing?.browser_hash === browser ? existing.challenge_id : null;
    const writes = await db.batch([
      db.prepare("DELETE FROM account_email_limits WHERE environment = ? AND window < ?").bind(environment, window),
      limit(db, environment, email, "send", id, window),
      db.prepare(`INSERT INTO account_email_challenges (environment,email,browser_hash,challenge_id,otp_hash,expires_at)
        SELECT ?,?,?,?,?,? WHERE ${BUDGET} AND ${GENERATION}
          AND (SELECT challenge_id FROM account_email_challenges WHERE environment = ? AND email = ?) IS ?
        ON CONFLICT (environment,email) DO UPDATE SET browser_hash=excluded.browser_hash,
          challenge_id=excluded.challenge_id,otp_hash=excluded.otp_hash,expires_at=excluded.expires_at,
          ready=0,attempts=0,consumed=0`)
        .bind(environment, email, browser, id, seal, at + CHALLENGE_MS, environment, id,
          environment, browser, previous, at, environment, email, existing?.challenge_id ?? null),
      db.prepare(`UPDATE account_google_logins SET state_hash = ?, prior_hash = ?, nonce = NULL, verifier = NULL
        WHERE environment = ? AND browser_hash = ? AND EXISTS
          (SELECT 1 FROM account_email_challenges WHERE environment = ? AND email = ? AND challenge_id = ?)`)
        .bind(id, prior, environment, browser, environment, email, id),
      db.prepare(`UPDATE account_google_logins SET state_hash = NULL, prior_hash = NULL
        WHERE environment = ? AND browser_hash = ? AND state_hash = ? AND browser_hash <> ? AND claimed = 0
          AND EXISTS (SELECT 1 FROM account_email_challenges WHERE environment = ? AND email = ? AND challenge_id = ?)`)
        .bind(environment, existing?.browser_hash ?? null, existing?.challenge_id ?? null, browser, environment, email, id),
    ]);
    if (writes[2].meta.changes !== 1) return;

    let delivered = false;
    try {
      delivered = await deliver({ environment, purpose: PURPOSE, email, code }) === true;
    } finally {
      if (delivered) {
        await db.prepare(`UPDATE account_email_challenges SET ready = 1
          WHERE environment = ? AND email = ? AND challenge_id = ? AND expires_at > ?`)
          .bind(environment, email, id, Date.now()).run();
      } else {
        await db.batch([
          db.prepare("DELETE FROM account_email_challenges WHERE environment = ? AND email = ? AND challenge_id = ?")
            .bind(environment, email, id),
          db.prepare("UPDATE account_google_logins SET state_hash = NULL, prior_hash = NULL WHERE environment = ? AND browser_hash = ? AND state_hash = ? AND claimed = 0")
            .bind(environment, browser, id),
        ]);
      }
    }
  }

  async function claim(db, browser, prior, email, code) {
    const at = Date.now(), event = crypto.randomUUID();
    const row = await db.prepare("SELECT challenge_id FROM account_email_challenges WHERE environment = ? AND email = ?")
      .bind(environment, email).first();
    const id = row?.challenge_id ?? null;
    const seal = await mac(await key(), environment, email, id, code);
    const results = await db.batch([
      limit(db, environment, email, "verify", event, Math.floor(at / WINDOW_MS)),
      db.prepare(`UPDATE account_email_challenges SET attempts = attempts + 1, consumed = (otp_hash = ?)
        WHERE environment = ? AND email = ? AND browser_hash = ? AND challenge_id = ?
          AND ready = 1 AND consumed = 0 AND attempts < 3 AND expires_at > ? AND ${BUDGET}
          AND ${GENERATION} AND EXISTS (SELECT 1 FROM account_google_logins
            WHERE environment = ? AND browser_hash = ? AND prior_hash IS ?)
        RETURNING consumed`)
        .bind(seal, environment, email, browser, id, at, environment, event, environment, browser, id, at,
          environment, browser, prior),
      db.prepare(`UPDATE account_google_logins SET claimed = 1
        WHERE environment = ? AND browser_hash = ? AND state_hash = ? AND claimed = 0
          AND EXISTS (SELECT 1 FROM account_email_challenges
            WHERE environment = ? AND email = ? AND challenge_id = ? AND consumed = 1)
        RETURNING browser_hash, state_hash, prior_hash, expires_at`)
        .bind(environment, browser, id, environment, email, id),
    ]);
    return results[1].results[0]?.consumed === 1 ? results[2].results[0] : null;
  }

  return { send, claim };
}
