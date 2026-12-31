// Synthetic quota storage adapter. A trusted caller binds one identity and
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
const READING_FIELDS = ["readingId", "unit", "limit", "remaining", "resetKind", "resetsAt", "observedAt", "staleAfter"];
const STORE = `INSERT INTO office_quota_synthetic.readings
  (environment, office_id, workspace, account_id, connection_id, provider, seat, billing, pool_id, window_id, source_kind, reading)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)
  ON CONFLICT (environment, office_id, workspace, account_id, connection_id, provider, seat, billing, pool_id, window_id, source_kind)
  DO UPDATE SET reading = EXCLUDED.reading`;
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
  const r = validateReading(JSON.parse(row.reading));
  return { ...r, source: { kind: row.source_kind, label: SOURCE_LABELS[row.source_kind] } };
}

function validateReading(input) {
  if (!own(input, READING_FIELDS)) {
    throw new TypeError("Invalid quota row");
  }
  const r = Object.fromEntries(READING_FIELDS.map(key => [key, input[key]]));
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
  return r;
}

function canonicalReading(input) {
  const reading = validateReading(input);
  for (const field of ["observedAt", "staleAfter", "resetsAt"]) {
    if (reading[field] === null) continue;
    if (/\.\d{4,}/.test(reading[field])) throw new TypeError("Sub-millisecond quota timestamps are unsupported");
    reading[field] = new Date(time(reading[field])).toISOString();
  }
  return reading;
}

function validatePool(rows) {
  if (rows.length > MAX_ROWS) throw new TypeError("Invalid persisted quota bounds");
  const windows = new Map();
  for (const row of rows) {
    const value = readingFrom(row);
    if (!windows.has(row.window_id)) windows.set(row.window_id, []);
    const readings = windows.get(row.window_id);
    if (readings.some(reading => reading.source.kind === value.source.kind)) {
      throw new TypeError("Duplicate persisted quota source");
    }
    readings.push(value);
  }
  if (windows.size > MAX_WINDOWS) throw new TypeError("Invalid persisted quota bounds");
  return windows;
}

function publicReading({ readingId, unit, limit, displayRemaining, source, observedAt, staleAfter, staleAfterSource,
  resetKind, resetsAt, state, exhausted, reasons }) {
  return { readingId, unit, limit: state === "unknown" ? null : limit, remaining: displayRemaining,
    source, observedAt, staleAfter, staleAfterSource, resetKind, resetsAt, state, exhausted, reasons };
}

function fixedScope(scope, pool, resolveContext, now) {
  const fixed = Object.freeze(Object.fromEntries(FIELDS.map(key => [key, scope?.[key]])));
  if (fixed.environment !== "test" || !syntheticId(fixed.officeId, "office-syn-") ||
      !["personal", "company"].includes(fixed.workspace) || !syntheticId(fixed.accountId, "account-syn-") ||
      !syntheticId(fixed.connectionId, "connection-syn-") || !syntheticId(fixed.provider, "provider-syn-") ||
      !["dot", "claude", "grok"].includes(fixed.seat) || !BILLING_KINDS.includes(fixed.billing) ||
      !syntheticId(fixed.poolId, "pool-syn-") || typeof pool?.connect !== "function" ||
      typeof resolveContext !== "function" || typeof now !== "function") {
    throw new TypeError("A fixed synthetic quota scope, pool, resolver and clock are required");
  }

  return fixed;
}

function monotonicClock(now) {
  // Like the Account reader, retain the highest trusted clock sample for this
  // view. Quota additionally declines to publish on a backwards sample.
  let latest = -Infinity;
  return function sampleClock() {
    const at = time(now());
    if (at === null || at < latest) throw new TypeError("Invalid quota clock");
    latest = at;
    return at;
  };
}

export function createSyntheticQuotaPgView({ pool, scope, resolveContext, now, enabled = false } = {}) {
  const fixed = fixedScope(scope, pool, resolveContext, now);
  const sampleClock = monotonicClock(now);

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
        if (destroy || rows.length === 0) return UNKNOWN;
        const windows = validatePool(rows);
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

// This fixture ingests only the latest observation for one preauthorized source.
// The resolver is trusted and must not derive authority from submitted fields.
export function createSyntheticQuotaPgIngest({
  pool, scope, sourceKind, resolveContext, now, maxObservationAgeMs, enabled = false,
} = {}) {
  const fixed = fixedScope(scope, pool, resolveContext, now);
  const sampleClock = monotonicClock(now);
  if (!SOURCE_KINDS.includes(sourceKind) || !Number.isSafeInteger(maxObservationAgeMs) ||
      maxObservationAgeMs < 0 || maxObservationAgeMs > 31 * 86400000) {
    throw new TypeError("An explicit synthetic source and bounded observation age are required");
  }
  const params = FIELDS.map(key => fixed[key]);
  async function authorized(context) {
    const principal = await resolveContext(context);
    return principal?.sourceKind === sourceKind && FIELDS.every(key => principal[key] === fixed[key]);
  }
  const rejected = reason => ({ status: "rejected", reason });

  return Object.freeze({
    async submit(context, input) {
      if (enabled !== true) return rejected("disabled");
      try {
        if (!await authorized(context)) return rejected("forbidden");
        let windowId, reading;
        try {
          if (!own(input, ["windowId", "reading"])) throw new TypeError("Invalid quota observation");
          windowId = input.windowId;
          if (!label(windowId)) throw new TypeError("Invalid quota window");
          reading = canonicalReading(input.reading);
        } catch {
          return rejected("invalid");
        }
        const sampleAt = time(reading.observedAt);
        if (sampleAt > sampleClock()) return rejected("future");

        const client = await pool.connect();
        let destroy = false, transaction = false, result;
        const disconnected = () => { destroy = true; };
        try {
          client.on?.("error", disconnected);
          await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
          transaction = true;
          await client.query("SET LOCAL lock_timeout = '2s'");
          await client.query("SET LOCAL statement_timeout = '3s'");
          await client.query("SET LOCAL idle_in_transaction_session_timeout = '5s'");
          // All sources of one pool share a lock. A hash collision can only
          // serialize unrelated writers; the SQL still uses the full scope.
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))", [JSON.stringify(params)]);
          const { rows } = await client.query(SELECT, params);
          const windows = validatePool(rows);
          const current = windows.get(windowId)?.find(row => row.source.kind === sourceKind);
          let prior;
          if (current) {
            const { source, ...stored } = current;
            prior = canonicalReading(stored);
          }
          const allowed = await authorized(context);
          const at = sampleClock();
          if (!allowed) result = rejected("forbidden");
          else if (prior && sampleAt < time(prior.observedAt)) result = rejected("older");
          else if (prior && sampleAt === time(prior.observedAt)) {
            result = JSON.stringify(prior) === JSON.stringify(reading) ? { status: "unchanged" } : rejected("conflict");
          } else if (at - sampleAt > maxObservationAgeMs) result = rejected("too_old");
          else if (!windows.has(windowId) && windows.size >= MAX_WINDOWS) result = rejected("window_limit");
          else {
            const written = await client.query(STORE, [...params, windowId, sourceKind, JSON.stringify(reading)]);
            if (written.rowCount !== 1) throw new Error("Quota write did not affect one row");
            result = { status: "stored" };
          }

          const finish = result.status === "stored" ? "COMMIT" : "ROLLBACK";
          const { command } = await client.query(finish);
          transaction = false;
          if (command !== finish) throw new Error("Unexpected transaction outcome");
        } catch (error) {
          if (transaction && !destroy) {
            try { await client.query("ROLLBACK"); } catch { /* Discard below. */ }
          }
          destroy = true;
          throw error;
        } finally {
          await client.release(destroy);
          if (!destroy) client.off?.("error", disconnected);
        }
        if (!destroy) return result;
      } catch {
        // Unavailable also covers an uncertain COMMIT response. The caller may
        // retry exactly the same observation without another logical update.
      }
      return { status: "unavailable" };
    },
  });
}
