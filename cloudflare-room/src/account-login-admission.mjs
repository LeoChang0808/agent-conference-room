// Login admission. An anonymous bootstrap is a signed value and writes nothing.
// Every opened login state takes one slot of a global D1 window, in the same
// batch that writes the login row, so all isolates share one limit. An exchange
// needs an opened state, so the same limit bounds provider calls and accounts.
export const LOGIN_MS = 300_000;
const SKEW_MS = 60_000;

const encode = bytes => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

// 32 bytes: expiry (6), random (10), truncated HMAC-SHA-256 (16).
async function mac(secret, origin, head) {
  const text = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", text.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const message = text.encode("account-login-bootstrap-v1|" + origin + "|" + encode(head));
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, message)).slice(0, 16);
}

export async function issueBootstrap(secret, origin, at) {
  const head = crypto.getRandomValues(new Uint8Array(16));
  for (let index = 5, rest = at + LOGIN_MS; index >= 0; index--, rest = Math.floor(rest / 256)) head[index] = rest % 256;
  return encode(new Uint8Array([...head, ...await mac(secret, origin, head)]));
}

/** The expiry of a value this server signed for this origin, else null. Reads no storage. */
export async function readBootstrap(secret, origin, value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  const bytes = Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), char => char.charCodeAt(0));
  // One spelling only: another spelling of the same bytes would hash to a new, unused generation.
  if (encode(bytes) !== value) return null;
  const head = bytes.slice(0, 16), expected = await mac(secret, origin, head);
  if (expected.reduce((difference, byte, index) => difference | (byte ^ bytes[16 + index]), 0) !== 0) return null;
  return head.slice(0, 6).reduce((total, byte) => total * 256 + byte, 0);
}

export const isLiveBootstrap = (expiry, at) => expiry !== null && expiry > at && expiry <= at + LOGIN_MS + SKEW_MS;

/** An explicit limit, or null. Only the local fixture has a default. */
export function loginLimit(value, fixture) {
  if (value === undefined && fixture) return 1000;
  return typeof value === "string" && /^[1-9][0-9]{0,5}$/.test(value) ? Number(value) : null;
}

const OPENABLE = "state_hash IS NULL AND claimed = 0 AND session_hash IS NULL AND expires_at > ?";
const ADMITTED = "EXISTS (SELECT 1 FROM account_login_admissions WHERE environment = ? AND admission_id = ?)";

/** Take a slot and allocate the login row, or write nothing. `write` runs only when admitted. */
async function admit(db, { environment, browser, at, limit }, allowed, args, write) {
  const id = crypto.randomUUID();
  const admitted = [environment, id];
  const results = await db.batch([
    db.prepare(`INSERT INTO account_login_admissions (environment, admission_id, expires_at)
      SELECT ?, ?, ? WHERE ${allowed} AND
        (SELECT COUNT(*) FROM account_login_admissions WHERE environment = ? AND expires_at > ?) < ?`)
      .bind(environment, id, at + LOGIN_MS, ...args, environment, at, limit),
    db.prepare(`INSERT INTO account_google_logins (environment, browser_hash, expires_at)
      SELECT ?, ?, ? WHERE ${ADMITTED} ON CONFLICT (environment, browser_hash) DO NOTHING`)
      .bind(environment, browser, at + LOGIN_MS, ...admitted),
    ...(write ? [write(admitted)] : []),
    // Cleanup rides on admitted writes, so a refusal changes nothing.
    db.prepare(`DELETE FROM account_google_logins WHERE environment = ? AND expires_at <= ? AND ${ADMITTED}`)
      .bind(environment, at - SKEW_MS, ...admitted),
    db.prepare(`DELETE FROM account_login_admissions WHERE environment = ? AND expires_at <= ? AND ${ADMITTED}`)
      .bind(environment, at - SKEW_MS, ...admitted),
  ]);
  return results[0].meta.changes === 1;
}

/** "opened", "busy" (this generation cannot open again now) or "limited". */
export async function openLoginState(db, { environment, browser, at, limit, state, nonce, verifier, prior }) {
  const blocked = `SELECT 1 FROM account_google_logins WHERE environment = ? AND browser_hash = ? AND NOT (${OPENABLE})`;
  const args = [environment, browser, at];
  const opened = await admit(db, { environment, browser, at, limit }, `NOT EXISTS (${blocked})`, args, admitted =>
    db.prepare(`UPDATE account_google_logins SET state_hash = ?, nonce = ?, verifier = ?, prior_hash = ?
      WHERE environment = ? AND browser_hash = ? AND ${OPENABLE} AND ${ADMITTED}`)
      .bind(state, nonce, verifier, prior, ...args, ...admitted));
  if (opened) return "opened";
  return await db.prepare(blocked).bind(...args).first() ? "busy" : "limited";
}

/** For the local Email path: the login row must exist before a code is bound to it. */
export async function ensureLoginGeneration(db, { environment, browser, at, limit }) {
  const exists = "SELECT 1 FROM account_google_logins WHERE environment = ? AND browser_hash = ?";
  if (await db.prepare(exists).bind(environment, browser).first()) return true;
  if (await admit(db, { environment, browser, at, limit }, `NOT EXISTS (${exists})`, [environment, browser])) return true;
  return Boolean(await db.prepare(exists).bind(environment, browser).first());
}
