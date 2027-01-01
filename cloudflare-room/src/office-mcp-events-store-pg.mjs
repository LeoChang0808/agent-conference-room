// PostgreSQL record backend for the optional MCP Events feature (package G).
// Same transaction shape as createMemoryEventsBackend. The pool is injected with
// the node-postgres shape (connect() -> client.query(text, values), release(destroy));
// no connection string or secret is read here. Default off, imported by no runtime.

const SETUP = [
  "BEGIN ISOLATION LEVEL READ COMMITTED",
  "SET LOCAL synchronous_commit = on",
  "SET LOCAL lock_timeout = '5s'",
  "SET LOCAL statement_timeout = '5s'",
  "SET LOCAL idle_in_transaction_session_timeout = '10s'",
];
const KEY = /^[A-Za-z0-9:._-]{1,255}$/;
const failure = (code, cause) => Object.assign(new Error(code, { cause }), { code });
const checkKey = key => { if (typeof key !== "string" || !KEY.test(key)) throw failure("E_EVENTS_KEY"); };
const checkLimit = limit => { if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw failure("E_EVENTS_LIMIT"); };
const DUE = `SELECT key, value::text AS value FROM office_mcp_events.records
  WHERE starts_with(key, $1) AND (
    (value->>'state' = 'pending' AND (value->>'nextAt')::bigint <= $2::bigint) OR
    (value->>'state' = 'leased' AND (value->>'leaseUntil')::bigint <= $2::bigint))
  ORDER BY key COLLATE "C" LIMIT $3::int FOR UPDATE SKIP LOCKED`;

export function createPgEventsBackend({ pool } = {}) {
  if (typeof pool?.connect !== "function") throw new TypeError("A PostgreSQL pool is required");
  async function transaction(work) {
    const client = await pool.connect();
    let destroy = false;
    try {
      for (const sql of SETUP) await client.query(sql);
      let open = true;
      const guard = () => { if (!open) throw failure("E_EVENTS_CLOSED"); };
      const rows = result => result.rows.map(row => ({ key: row.key, value: JSON.parse(row.value) }));
      const tx = Object.freeze({
        async get(key) {
          guard(); checkKey(key);
          const { rows: found } = await client.query(
            "SELECT value::text AS value FROM office_mcp_events.records WHERE key = $1 FOR UPDATE", [key]);
          return found.length ? JSON.parse(found[0].value) : null;
        },
        async put(key, value) {
          guard(); checkKey(key);
          if (value === null || value === undefined) throw failure("E_EVENTS_VALUE");
          await client.query(`INSERT INTO office_mcp_events.records (key, value) VALUES ($1, $2::json)
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [key, JSON.stringify(value)]);
        },
        async delete(key) { guard(); checkKey(key); await client.query("DELETE FROM office_mcp_events.records WHERE key = $1", [key]); },
        async list(prefix, limit, after) {
          guard(); checkKey(prefix); checkLimit(limit); if (after !== undefined) checkKey(after);
          // COLLATE "C" so the order matches the memory backend's code-unit order.
          return rows(await client.query(`SELECT key, value::text AS value FROM office_mcp_events.records
            WHERE starts_with(key, $1) AND ($3::text IS NULL OR key COLLATE "C" > $3::text COLLATE "C")
            ORDER BY key COLLATE "C" LIMIT $2::int`, [prefix, limit, after ?? null]));
        },
        async due(prefix, now, limit) {
          guard(); checkKey(prefix); checkLimit(limit);
          if (!Number.isSafeInteger(now)) throw failure("E_EVENTS_CLOCK");
          return rows(await client.query(DUE, [prefix, now, limit]));
        },
        async lock(name) {
          guard(); checkKey(name);
          await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 7)) IS NULL AS locked", [name]);
        },
      });
      let result;
      try {
        result = await work(tx);
      } finally {
        open = false;
      }
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { destroy = true; }
      throw error;
    } finally {
      client.release(destroy);
    }
  }
  return Object.freeze({ transaction });
}
