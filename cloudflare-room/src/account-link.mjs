const LINK_MS = 120_000;
const PROOF_MS = 60_000;

const active = `
  SELECT s.environment, s.token_hash, s.account_id, s.expires_at, s.idle_expires_at, s.csrf_hash
  FROM account_sessions s JOIN accounts a
    ON a.environment = s.environment AND a.account_id = s.account_id
  WHERE s.environment = ? AND s.token_hash = ?
    AND s.revoked_at IS NULL AND a.revoked_at IS NULL
    AND s.expires_at > ? AND s.idle_expires_at > ?
`;

export async function beginAccountLink(db, { environment, session, csrf, browser, link, at }) {
  const result = await db.batch([
    db.prepare("DELETE FROM account_links WHERE environment = ? AND expires_at <= ?").bind(environment, at),
    db.prepare(`INSERT INTO account_links (environment, link_hash, browser_hash, account_id, session_hash, expires_at)
      SELECT environment, ?, ?, account_id, token_hash, min(expires_at, ?) FROM (${active}) WHERE csrf_hash = ?`)
      .bind(link, browser, at + LINK_MS, environment, session, at, at, csrf),
  ]);
  return result[1].meta.changes === 1;
}

// Server-internal handoff after verification in a dedicated link flow.
// Ordinary login results and client-supplied claims do not reach this boundary.
export async function storeVerifiedLinkProof(db, { environment, link, session, browser, slot, proof, at }) {
  if (environment !== "test" || proof?.purpose !== "link" || !["existing", "incoming"].includes(slot) ||
      !["google", "email"].includes(proof.provider) || typeof proof.subject !== "string" || !proof.subject ||
      proof.issuer !== (proof.provider === "google" ? "https://accounts.google.com" : "email")) return false;
  const result = await verifiedLinkProofStatement(db, { environment, link, session, browser, slot, proof, at }).run();
  return result.meta.changes === 1;
}

// A verified Email OTP can claim the challenge and write its proof in the
// same batch. The guard is server-owned SQL; request data is bound separately.
export function verifiedLinkProofStatement(db, { environment, link, session, browser, slot, proof, at }, guard = "1", parameters = []) {
  return db.prepare(`INSERT INTO account_link_proofs
    SELECT l.environment, l.link_hash, ?, ?, ?, ?, min(l.expires_at, ?)
    FROM account_links l JOIN (${active}) s
      ON s.environment = l.environment AND s.token_hash = l.session_hash AND s.account_id = l.account_id
    WHERE l.link_hash = ? AND l.browser_hash = ? AND l.expires_at > ? AND l.consumed_hash IS NULL
      AND ((? = 'existing' AND EXISTS (SELECT 1 FROM account_identities i
        WHERE i.environment = l.environment AND i.provider = ? AND i.issuer = ? AND i.subject = ?
          AND i.account_id = l.account_id))
        OR (? = 'incoming' AND NOT EXISTS (SELECT 1 FROM account_identities i
          WHERE i.environment = l.environment AND i.provider = ? AND i.issuer = ? AND i.subject = ?)))
      AND ${guard}
    ON CONFLICT DO NOTHING`)
    .bind(slot, proof.provider, proof.issuer, proof.subject, at + PROOF_MS,
      environment, session, at, at, link, browser, at,
      slot, proof.provider, proof.issuer, proof.subject, slot, proof.provider, proof.issuer, proof.subject,
      ...parameters);
}

export async function completeAccountLink(db, { environment, session, csrf, browser, link, next, nextCsrf, at }) {
  const marker = [environment, link, next];
  const result = await db.batch([
    db.prepare(`UPDATE account_links SET consumed_hash = ?
      WHERE environment = ? AND link_hash = ? AND browser_hash = ? AND session_hash = ?
        AND expires_at > ? AND consumed_hash IS NULL
        AND EXISTS (SELECT 1 FROM (${active}) s
          WHERE s.csrf_hash = ? AND s.account_id = account_links.account_id)
        AND EXISTS (
          SELECT 1 FROM account_link_proofs old
          JOIN account_link_proofs new ON new.environment = old.environment AND new.link_hash = old.link_hash
          JOIN account_identities i ON i.environment = old.environment AND i.provider = old.provider
            AND i.issuer = old.issuer AND i.subject = old.subject AND i.account_id = account_links.account_id
          WHERE old.environment = account_links.environment AND old.link_hash = account_links.link_hash
            AND old.slot = 'existing' AND new.slot = 'incoming' AND old.provider <> new.provider
            AND old.expires_at > ? AND new.expires_at > ?
            AND NOT EXISTS (SELECT 1 FROM account_identities used WHERE used.environment = new.environment
              AND used.provider = new.provider AND used.issuer = new.issuer AND used.subject = new.subject)
        )`).bind(next, environment, link, browser, session, at, environment, session, at, at, csrf, at, at),
    db.prepare(`INSERT INTO account_identities (environment, provider, issuer, subject, account_id)
      SELECT p.environment, p.provider, p.issuer, p.subject, l.account_id
      FROM account_links l JOIN account_link_proofs p
        ON p.environment = l.environment AND p.link_hash = l.link_hash AND p.slot = 'incoming'
      WHERE l.environment = ? AND l.link_hash = ? AND l.consumed_hash = ?`).bind(...marker),
    db.prepare(`INSERT INTO account_sessions (environment, token_hash, account_id, csrf_hash, expires_at, idle_expires_at)
      SELECT l.environment, l.consumed_hash, l.account_id, ?, s.expires_at, s.idle_expires_at
      FROM account_links l JOIN account_sessions s ON s.environment = l.environment AND s.token_hash = l.session_hash
      WHERE l.environment = ? AND l.link_hash = ? AND l.consumed_hash = ?
      RETURNING expires_at`).bind(nextCsrf, ...marker),
    db.prepare(`UPDATE account_sessions SET revoked_at = ? WHERE environment = ? AND token_hash = ?
      AND EXISTS (SELECT 1 FROM account_links WHERE environment = ? AND link_hash = ? AND consumed_hash = ?)`)
      .bind(at, environment, session, ...marker),
    db.prepare(`DELETE FROM account_link_proofs WHERE environment = ? AND link_hash = ?
      AND EXISTS (SELECT 1 FROM account_links WHERE environment = ? AND link_hash = ? AND consumed_hash = ?)`)
      .bind(environment, link, ...marker),
  ]);
  return result[2].results[0] ?? null;
}

export async function beginGoogleLinkAuth(db, { environment, session, browser, link, csrf, state, nonce, verifier, slot, clientId, at }) {
  const result = await db.prepare(`INSERT INTO account_google_link_auth
    SELECT l.environment, ?, l.link_hash, l.session_hash, l.browser_hash, ?, ?, ?, ?, l.expires_at
    FROM account_links l JOIN (${active}) s
      ON s.environment = l.environment AND s.token_hash = l.session_hash AND s.account_id = l.account_id
    WHERE l.link_hash = ? AND l.browser_hash = ? AND l.expires_at > ? AND l.consumed_hash IS NULL AND s.csrf_hash = ?
      AND NOT EXISTS (SELECT 1 FROM account_link_proofs p
        WHERE p.environment = l.environment AND p.link_hash = l.link_hash AND p.slot = ?)`)
    .bind(state, slot, clientId, nonce, verifier, environment, session, at, at, link, browser, at, csrf, slot).run();
  return result.meta.changes === 1;
}

export async function claimGoogleLinkAuth(db, { environment, session, browser, state, clientId, at }) {
  return db.prepare(`DELETE FROM account_google_link_auth
    WHERE environment = ? AND session_hash = ? AND browser_hash = ? AND state_hash = ?
      AND client_id = ? AND expires_at > ?
      AND EXISTS (SELECT 1 FROM (${active}) s JOIN account_links l
        ON l.environment = s.environment AND l.session_hash = s.token_hash AND l.account_id = s.account_id
        WHERE l.link_hash = account_google_link_auth.link_hash AND l.expires_at > ? AND l.consumed_hash IS NULL)
    RETURNING link_hash, slot, nonce, verifier`)
    .bind(environment, session, browser, state, clientId, at, environment, session, at, at, at).first();
}

export { LINK_MS };

export async function accountLinkStatus(db, { environment, session, browser, link, at }) {
  const results = await db.batch([
    db.prepare("SELECT 1 FROM (" + active + ")").bind(environment, session, at, at),
    db.prepare(`SELECT DISTINCT i.provider FROM (${active}) s
      JOIN account_identities i ON i.environment=s.environment AND i.account_id=s.account_id ORDER BY i.provider`)
      .bind(environment, session, at, at),
    db.prepare(`SELECT p.slot FROM account_links l
      JOIN (${active}) s ON s.environment=l.environment AND s.token_hash=l.session_hash AND s.account_id=l.account_id
      LEFT JOIN account_link_proofs p ON p.environment=l.environment AND p.link_hash=l.link_hash AND p.expires_at>?
      WHERE l.link_hash=? AND l.browser_hash=? AND l.expires_at>? AND l.consumed_hash IS NULL`)
      .bind(environment, session, at, at, at, link, browser, at),
  ]);
  if (!results[0].results.length) return null;
  const slots = results[2].results.map(row => row.slot);
  return {
    providers: results[1].results.map(row => row.provider),
    link: slots.length ? { existing: slots.includes("existing"), incoming: slots.includes("incoming") } : null,
    expired: Boolean(link && !slots.length),
  };
}

export async function cancelAccountLink(db, { environment, session, csrf, browser, link, at }) {
  const result = await db.prepare(`DELETE FROM account_links
    WHERE environment=? AND link_hash=? AND browser_hash=? AND session_hash=? AND consumed_hash IS NULL
      AND EXISTS (SELECT 1 FROM (${active}) s WHERE s.csrf_hash=? AND s.account_id=account_links.account_id)`)
    .bind(environment, link, browser, session, environment, session, at, at, csrf).run();
  return result.meta.changes === 1;
}
