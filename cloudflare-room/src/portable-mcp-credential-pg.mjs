// Synthetic fixture only. The injected primary pool must bound checkout and
// query time. Load digests through the isolated test fixture, outside HTTP.
import { createHash } from "node:crypto";
import { SCOPES } from "./core.mjs";

export function createPortableMcpCredentialLookup({
  enabled = false, pool, contexts, principal, issuer, resource, connectionId, now = Date.now,
} = {}) {
  if (enabled !== true) return async () => undefined;
  const allowedScopes = [...SCOPES];
  const syntheticUrl = /^https:\/\/[a-z0-9-]+\.invalid\/[a-z0-9-]+$/;
  if (principal?.kind !== "agent" || principal.environment !== "test" ||
      !/^office-syn-[a-z0-9-]{1,64}$/.test(principal.officeId) ||
      !/^room-syn-[a-z0-9-]{1,64}$/.test(principal.roomId) ||
      ![issuer, resource].every(value => typeof value === "string" && syntheticUrl.test(value) && value.length <= 160) ||
      typeof connectionId !== "string" || !/^connection-syn-[a-z0-9-]{1,64}$/.test(connectionId) ||
      !Array.isArray(principal.scopes) || !principal.scopes.length ||
      new Set(principal.scopes).size !== principal.scopes.length ||
      !Array.from(principal.scopes).every(scope => allowedScopes.includes(scope)) ||
      typeof pool?.connect !== "function" || typeof now !== "function") {
    throw new TypeError("Fixed synthetic MCP credential binding required");
  }

  // Validate against the same context source used by the meeting and transport.
  const fixedPrincipal = { ...structuredClone(principal), scopes: principal.scopes.toSorted() };
  contexts.issue(fixedPrincipal);
  const binding = JSON.stringify({ ...fixedPrincipal, issuer, resource, connectionId });
  let clockHighWater = -1;
  function observeClock() {
    const value = now();
    if (!Number.isSafeInteger(value) || value < 0 || value < clockHighWater) {
      throw new TypeError("Invalid credential clock");
    }
    clockHighWater = value;
    return value;
  }

  let lastContext;
  let lastDigest;

  return async function resolveContext(authorization, { signal } = {}) {
    if (signal?.aborted || typeof authorization !== "string" ||
        authorization.length !== 75 || !/^Bearer syn_[a-f0-9]{64}$/.test(authorization)) return undefined;

    const digest = createHash("sha256").update(authorization.slice(7)).digest("hex");
    let client, row, discard = false;
    const disconnected = () => { discard = true; };
    try {
      const startedAt = observeClock();
      client = await pool.connect();
      client.on?.("error", disconnected);
      signal?.throwIfAborted();
      const { rows } = await client.query(
        `SELECT issued_at_ms::text AS issued, expires_at_ms::text AS expires,
                (pg_catalog.pg_is_in_recovery() IS FALSE)::text AS primary
           FROM office_mcp_synthetic.credentials
          WHERE digest = $1 AND binding = $2::jsonb AND revoked IS FALSE
            AND pg_catalog.pg_is_in_recovery() IS FALSE`,
        [digest, binding],
      );
      const finishedAt = observeClock();
      if (rows.length === 1) row = rows[0];
      if (row?.primary !== "true" || ![row.issued, row.expires].every(value => typeof value === "string" && /^[0-9]{1,16}$/.test(value))) {
        return undefined;
      }
      const issued = Number(row.issued), expires = Number(row.expires);
      if (![issued, expires].every(Number.isSafeInteger) ||
          issued > startedAt || expires <= finishedAt || expires - issued > 3600000) {
        return undefined;
      }
    } catch {
      discard = true;
      return undefined;
    } finally {
      if (client) {
        try {
          // Keep the checked-out error listener on a destroyed client.
          client.release(discard);
          if (!discard) client.off?.("error", disconnected);
        } catch {
          discard = true;
        }
      }
    }
    if (discard || signal?.aborted) return undefined;

    // HTTP session equality needs a stable opaque handle. Authorization still
    // visits the primary on every call. Room tools independently check grants.
    if (digest !== lastDigest) {
      lastContext = contexts.issue(fixedPrincipal);
      lastDigest = digest;
    }
    return lastContext;
  };
}
