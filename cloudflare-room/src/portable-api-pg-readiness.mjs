// Readiness for the synthetic room storage schema. No migration, room data,
// connection strings, or driver diagnostics cross this boundary.
const SCHEMA_READY = `
WITH relations AS (
  SELECT rel.oid, rel.relname
  FROM pg_catalog.pg_class rel
  JOIN pg_catalog.pg_namespace ns ON ns.oid = rel.relnamespace
  WHERE ns.nspname = 'office_synthetic' AND rel.relkind = 'r' AND rel.relpersistence = 'p'
    AND rel.relname IN ('room_anchors', 'room_records')
), expected(relation, column_name, column_type) AS (
  VALUES ('room_anchors', 'environment', 'text'), ('room_anchors', 'office_id', 'text'),
         ('room_anchors', 'room_id', 'text'), ('room_records', 'environment', 'text'),
         ('room_records', 'office_id', 'text'), ('room_records', 'room_id', 'text'),
         ('room_records', 'record', 'text'), ('room_records', 'value', 'json')
), keys AS (
  SELECT c.contype, r.relname, c.confrelid,
    ARRAY(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY AS k(num, ord)
          JOIN pg_catalog.pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.num
          ORDER BY k.ord) AS columns,
    ARRAY(SELECT a.attname::text FROM unnest(c.confkey) WITH ORDINALITY AS k(num, ord)
          JOIN pg_catalog.pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.num
          ORDER BY k.ord) AS referenced_columns
  FROM pg_catalog.pg_constraint c
  JOIN relations r ON r.oid = c.conrelid
  WHERE c.contype IN ('p', 'f') AND c.convalidated AND NOT c.condeferrable
)
SELECT (
  NOT EXISTS (
    SELECT 1 FROM expected e
    WHERE NOT EXISTS (
      SELECT 1 FROM relations r
      JOIN pg_catalog.pg_attribute a ON a.attrelid = r.oid
      WHERE r.relname = e.relation AND a.attname = e.column_name
        AND a.attnum > 0 AND NOT a.attisdropped AND a.attnotnull
        AND a.atttypid = ('pg_catalog.' || e.column_type)::pg_catalog.regtype
    )
  )
  AND EXISTS (SELECT 1 FROM keys WHERE relname = 'room_anchors' AND contype = 'p'
    AND columns = ARRAY['environment','office_id','room_id'])
  AND EXISTS (SELECT 1 FROM keys WHERE relname = 'room_records' AND contype = 'p'
    AND columns = ARRAY['environment','office_id','room_id','record'])
  AND EXISTS (SELECT 1 FROM keys WHERE relname = 'room_records' AND contype = 'f'
    AND confrelid = (SELECT oid FROM relations WHERE relname = 'room_anchors')
    AND columns = ARRAY['environment','office_id','room_id'] AND referenced_columns = columns)
)::text AS ready`;

export function createPortablePgReadinessProbe({ pool } = {}) {
  if (typeof pool?.connect !== "function") throw new TypeError("An injected PostgreSQL pool is required");

  return async function probeReadiness({ signal } = {}) {
    if (signal?.aborted) return false;
    let client, destroy = false, abort;
    const disconnected = () => { destroy = true; };
    try {
      client = await pool.connect();
      client.on?.("error", disconnected);
      if (signal?.aborted) return false;

      // A late query rejection is still observed after abort wins the race.
      // Check before every statement so a late reply cannot start more work.
      const query = sql => {
        signal?.throwIfAborted();
        return client.query(sql);
      };
      const check = async () => {
        await query("BEGIN READ ONLY");
        await query("SET LOCAL statement_timeout = '200ms'");
        const result = await query(SCHEMA_READY);
        await query("ROLLBACK");
        return !destroy && !signal?.aborted && result.rows[0]?.ready === "true";
      };
      if (!signal) return await check();
      const cancelled = new Promise(resolve => {
        abort = () => {
          destroy = true;
          resolve(false);
        };
        signal.addEventListener("abort", abort, { once: true });
      });
      return await Promise.race([cancelled, check()]);
    } catch {
      destroy = true;
      return false;
    } finally {
      if (abort) signal.removeEventListener("abort", abort);
      if (client) {
        // Destroy closes an unfinished transaction. Keep the listener on that
        // discarded client so teardown errors cannot become uncaught events.
        const discard = destroy;
        try { client.release(discard); }
        finally { if (!discard) client.off?.("error", disconnected); }
      }
    }
  };
}
