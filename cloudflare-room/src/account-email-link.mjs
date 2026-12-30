import { BUDGET, WINDOW_MS, limit, otp } from "./account-email-otp.mjs";
import { verifiedLinkProofStatement } from "./account-link.mjs";

const encoder = new TextEncoder();
const LIVE_LINK = `
  SELECT l.environment, l.link_hash, l.account_id, l.expires_at
  FROM account_links l
  JOIN account_sessions s ON s.environment = l.environment AND s.token_hash = l.session_hash AND s.account_id = l.account_id
  JOIN accounts a ON a.environment = s.environment AND a.account_id = s.account_id
  WHERE l.environment = ? AND l.link_hash = ? AND l.session_hash = ? AND l.browser_hash = ?
    AND l.consumed_hash IS NULL AND l.expires_at > ? AND s.expires_at > ? AND s.idle_expires_at > ?
    AND s.revoked_at IS NULL AND a.revoked_at IS NULL AND s.csrf_hash = ?
`;

export function createEmailLink({ secret, deliver }) {
  if (typeof deliver !== "function" || typeof secret !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(secret)) {
    throw new TypeError("Local Email sink and fixture key required");
  }

  async function mac({ environment, link, session, browser, slot, email }, nonce, code) {
    const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key,
      encoder.encode(JSON.stringify([environment, "link", link, session, browser, slot, email, nonce, code]))));
    return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
  }

  function live({ environment, link, session, browser, csrf }, at) {
    return [environment, link, session, browser, at, at, at, csrf];
  }

  async function send(db, binding) {
    const { environment, link, slot, email } = binding;
    const nonce = crypto.randomUUID(), code = otp();
    const seal = await mac(binding, nonce, code);
    const at = Date.now(), window = Math.floor(at / WINDOW_MS);
    const writes = await db.batch([
      db.prepare("DELETE FROM account_email_limits WHERE environment = ? AND window < ?").bind(environment, window),
      limit(db, environment, email, "send", nonce, window),
      db.prepare(`INSERT INTO account_email_link_challenges (environment,link_hash,slot,email,nonce,otp_hash,expires_at)
        SELECT l.environment,l.link_hash,?,?,?,?,min(l.expires_at,?) FROM (${LIVE_LINK}) l
        WHERE ${BUDGET} AND NOT EXISTS (SELECT 1 FROM account_link_proofs p
          WHERE p.environment=l.environment AND p.link_hash=l.link_hash AND p.slot=?)
        AND CASE WHEN ? = 'existing' THEN EXISTS (SELECT 1 FROM account_identities i
          WHERE i.environment=l.environment AND i.provider='email' AND i.issuer='email'
            AND i.subject=? AND i.account_id=l.account_id)
        ELSE NOT EXISTS (SELECT 1 FROM account_identities i
          WHERE i.environment=l.environment AND i.provider='email' AND i.issuer='email' AND i.subject=?) END
        ON CONFLICT (environment,link_hash,slot) DO UPDATE SET email=excluded.email,nonce=excluded.nonce,
          otp_hash=excluded.otp_hash,expires_at=excluded.expires_at,ready=0,attempts=0,consumed_by=NULL`)
        .bind(slot, email, nonce, seal, at + 120_000, ...live(binding, at),
          environment, nonce, slot, slot, email, email),
    ]);
    if (writes[2].meta.changes !== 1) return;
    if (await deliver({ environment, purpose: "link", email, code, challenge: nonce }) === true) {
      await db.prepare(`UPDATE account_email_link_challenges SET ready=1
        WHERE environment=? AND link_hash=? AND slot=? AND nonce=? AND expires_at>?`)
        .bind(environment, link, slot, nonce, Date.now()).run();
    }
  }

  async function verify(db, binding, nonce, code) {
    const { environment, link, slot, email } = binding;
    const claim = crypto.randomUUID(), seal = await mac(binding, nonce, code);
    const at = Date.now();
    const results = await db.batch([
      limit(db, environment, email, "verify", claim, Math.floor(at / WINDOW_MS)),
      db.prepare(`UPDATE account_email_link_challenges
        SET attempts=attempts+1, consumed_by=CASE WHEN otp_hash=? THEN ? ELSE NULL END
        WHERE environment=? AND link_hash=? AND slot=? AND email=? AND nonce=?
          AND expires_at>? AND ready=1 AND attempts<3 AND consumed_by IS NULL
          AND ${BUDGET} AND EXISTS (${LIVE_LINK})`)
        .bind(seal, claim, environment, link, slot, email, nonce, at, environment, claim, ...live(binding, at)),
      verifiedLinkProofStatement(db, { ...binding, at, proof: { provider: "email", issuer: "email", subject: email } },
        `EXISTS (SELECT 1 FROM account_email_link_challenges
          WHERE environment=? AND link_hash=? AND slot=? AND consumed_by=?)`, [environment, link, slot, claim]),
    ]);
    return results[2].meta.changes === 1;
  }

  return { send, verify };
}
