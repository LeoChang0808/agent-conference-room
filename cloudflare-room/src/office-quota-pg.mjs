// Synthetic read-only quota adapter. A trusted caller binds one identity and
// one pool; neither the query nor the output joins different scopes.
import { BILLING_KINDS, evaluateWindowSet, isKnownUnit, parseTime, RESET_KINDS, SOURCE_KINDS } from "./office-quota-model.mjs";

const FIELDS = ["environment", "officeId", "workspace", "accountId", "connectionId", "provider", "seat", "billing", "poolId"];
const MAX_WINDOWS = 8;
const MAX_ROWS = MAX_WINDOWS * SOURCE_KINDS.length;
const UNKNOWN = Object.freeze({ synthetic: true, status: "unknown", windows: Object.freeze([]) });
const SOURCE_LABELS = {
  official: "Synthetic official fixture",
  lead_self_report: "Synthetic lead self-report",
  manual_snapshot: "Synthetic manual snapshot",
};
const SELECT = `SELECT window_id, source_kind, reading::text AS reading
  FROM office_quota_synthetic.readings
  WHERE environment = $1 AND office_id = $2 AND workspace = $3 AND account_id = $4
    AND connection_id = $5 AND provider = $6 AND seat = $7 AND billing = $8 AND pool_id = $9
  ORDER BY window_id, source_kind LIMIT ${MAX_ROWS + 1}`;

function syntheticId(value, prefix) {
  return typeof value === "string" && value.startsWith(prefix) && /^[A-Za-z0-9._-]{1,64}$/.test(value.slice(prefix.length));
}
const label = value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value);
const own = (value, keys) => value !== null && typeof value === "object" && !Array.isArray(value) &&
  Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

function time(value) {
  if (typeof value !== "string" || value.length > 35) return null;
  const parsed = parseTime(value);
  if (parsed === null) return null;
  const day = value.slice(0, 10);
  const midnight = parseTime(day + "T00:00:00Z");
  return midnight !== null && new Date(midnight).toISOString().slice(0, 10) === day ? parsed : null;
}

function readingFrom(row) {
  if (!label(row.window_id) || !SOURCE_KINDS.includes(row.source_kind) ||
      typeof row.reading !== "string" || Buffer.byteLength(row.reading) > 1024) throw new TypeError("Invalid quota row");
  const r = JSON.parse(row.reading);
  if (!own(r, ["readingId", "unit", "limit", "remaining", "resetKind", "resetsAt", "observedAt", "staleAfter"])) {
    throw new TypeError("Invalid quota row");
  }
  const amount = value => value === null || (Number.isFinite(value) && value >= 0 &&
    value <= (r.unit === "percent" ? 100 : Number.MAX_SAFE_INTEGER));
  const observed = time(r.observedAt);
  const stale = time(r.staleAfter);
  const reset = time(r.resetsAt);
  if (!label(r.readingId) || !(r.unit === null ? r.limit === null && r.remaining === null : isKnownUnit(r.unit)) ||
      !amount(r.limit) || !amount(r.remaining) || (r.limit !== null && r.remaining !== null && r.remaining > r.limit) ||
      !RESET_KINDS.includes(r.resetKind) || observed === null ||
      (r.staleAfter !== null && (stale === null || stale < observed)) ||
      (r.resetsAt !== null && (reset === null || r.resetKind === "none"))) {
    throw new TypeError("Invalid quota reading");
  }
  return { ...r, source: { kind: row.source_kind, label: SOURCE_LABELS[row.source_kind] } };
}

function publicReading({ readingId, unit, limit, displayRemaining, source, observedAt, staleAfter, staleAfterSource,
  resetKind, resetsAt, state, exhausted, reasons }) {
  return { readingId, unit, limit: state === "unknown" ? null : limit, remaining: displayRemaining,
    source, observedAt, staleAfter, staleAfterSource, resetKind, resetsAt, state, exhausted, reasons };
}

export function createSyntheticQuotaPgView({ pool, scope, resolveContext, now, enabled = false } = {}) {
  const fixed = Object.freeze(Object.fromEntries(FIELDS.map(key => [key, scope?.[key]])));
  if (fixed.environment !== "test" || !syntheticId(fixed.officeId, "office-syn-") ||
      !["personal", "company"].includes(fixed.workspace) || !syntheticId(fixed.accountId, "account-syn-") ||
      !syntheticId(fixed.connectionId, "connection-syn-") || !syntheticId(fixed.provider, "provider-syn-") ||
      !["dot", "claude", "grok"].includes(fixed.seat) || !BILLING_KINDS.includes(fixed.billing) ||
      !syntheticId(fixed.poolId, "pool-syn-") || typeof pool?.connect !== "function" ||
      typeof resolveContext !== "function" || typeof now !== "function") {
    throw new TypeError("A fixed synthetic quota scope, pool, resolver and clock are required");
  }

  // Like the Account reader, retain the highest trusted clock sample for this
  // view. Quota additionally declines to publish on a backwards sample.
  let latest = -Infinity;
  function sampleClock() {
    const at = time(now());
    if (at === null || at < latest) throw new TypeError("Invalid quota clock");
    latest = at;
    return at;
  }

  return Object.freeze({
    async read(context) {
      if (enabled !== true) return UNKNOWN;
      try {
        const principal = await resolveContext(context);
        if (!principal || !FIELDS.every(key => principal[key] === fixed[key])) return UNKNOWN;
        sampleClock();

        const client = await pool.connect();
        let destroy = false, rows;
        const disconnected = () => { destroy = true; };
        try {
          client.on?.("error", disconnected);
          ({ rows } = await client.query(SELECT, FIELDS.map(key => fixed[key])));
        } catch (error) {
          destroy = true;
          throw error;
        } finally {
          // Keep the guard across release. A discarded checkout or a release
          // that fails may emit a late socket error, so keep its guard attached.
          await client.release(destroy);
          if (!destroy) client.off?.("error", disconnected);
        }
        const at = sampleClock();
        if (destroy || rows.length === 0 || rows.length > MAX_ROWS) return UNKNOWN;

        const windows = new Map();
        for (const row of rows) {
          const value = readingFrom(row);
          if (!windows.has(row.window_id)) windows.set(row.window_id, []);
          const readings = windows.get(row.window_id);
          if (readings.some(reading => reading.source.kind === value.source.kind)) return UNKNOWN;
          readings.push(value);
        }
        if (windows.size > MAX_WINDOWS) return UNKNOWN;
        const result = evaluateWindowSet([...windows].map(([windowId, readings]) => ({ windowId, readings })), at);
        return { synthetic: true, status: "read", billing: fixed.billing, windows: result.windows.map(window => ({
          windowId: window.windowId, primary: publicReading(window),
          readings: window.readings.map(publicReading), sourceDisagreement: window.sourceDisagreement,
        })) };
      } catch {
        return UNKNOWN;
      }
    },
  });
}
