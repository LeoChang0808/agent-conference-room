// PostgreSQL backend for the portable room storage port. Synthetic test scope,
// default off, imported by no Worker or API. All record, envelope and scope rules
// stay in the port; this file only stores JSON and runs one room transaction.
//
// The pool is injected and has the node-postgres shape: connect() gives a client
// with query(text, values) and release(destroy). No connection string or secret
// is read here.

import { createRoomStoragePort } from "./office-room-storage-port.mjs";

// Fixture values, not approved limits.
const SETUP = [
  "BEGIN ISOLATION LEVEL READ COMMITTED",
  "SET LOCAL synchronous_commit = on",
  "SET LOCAL lock_timeout = '5s'",
  "SET LOCAL statement_timeout = '5s'",
  "SET LOCAL idle_in_transaction_session_timeout = '10s'",
];
const ANCHOR = `INSERT INTO office_synthetic.room_anchors (environment, office_id, room_id)
  VALUES ($1, $2, $3) ON CONFLICT (environment, office_id, room_id) DO NOTHING`;
const LOCK = `SELECT 1 AS locked FROM office_synthetic.room_anchors
  WHERE environment = $1 AND office_id = $2 AND room_id = $3 FOR UPDATE`;
const GET = `SELECT value::text AS value FROM office_synthetic.room_records
  WHERE environment = $1 AND office_id = $2 AND room_id = $3 AND record = $4`;
const PUT = `INSERT INTO office_synthetic.room_records (environment, office_id, room_id, record, value)
  VALUES ($1, $2, $3, $4, $5::json)
  ON CONFLICT (environment, office_id, room_id, record) DO UPDATE SET value = EXCLUDED.value`;

const failure = (code, cause) => Object.assign(new Error(code, { cause }), { code });

/**
 * Throws unless JSON gives back exactly the same value. The port has already
 * run structuredClone, so only types that survive that copy arrive here.
 */
function assertJson(value, ancestors = new Set()) {
  if (value === null || typeof value === "boolean" || typeof value === "string") return;
  if (typeof value === "number") {
    if (Number.isFinite(value) && !Object.is(value, -0)) return;
  } else if (typeof value === "object" && !ancestors.has(value)) {
    const list = Array.isArray(value);
    const keys = Object.keys(value);
    // A list has exactly the indexes 0..length-1: no holes, no extra names.
    const exact = list
      ? keys.length === value.length && keys.every((key, index) => key === String(index))
      : Object.getPrototypeOf(value) === Object.prototype;
    if (exact) {
      ancestors.add(value);
      for (const key of keys) assertJson(value[key], ancestors);
      ancestors.delete(value);
      return;
    }
  }
  throw new TypeError("Invalid room record value");
}

/** One room's `transaction(work)` over PostgreSQL, as the port expects it. */
function roomBackend(pool, scope) {
  const room = [scope.environment, scope.officeId, scope.roomId];
  const prefix = `office:v2:${room.join(":")}:`;
  const recordOf = key => {
    if (!key.startsWith(prefix)) throw new TypeError("Key outside the room partition");
    return key.slice(prefix.length);
  };

  return {
    async transaction(work) {
      const client = await pool.connect();
      // A connection in an unknown state is destroyed instead of being reused.
      let destroy = false;
      const lost = () => { destroy = true; };
      client.on?.("error", lost);
      try {
        let result;
        try {
          for (const statement of SETUP) await client.query(statement);
          await client.query(ANCHOR, room);
          if ((await client.query(LOCK, room)).rows.length !== 1) throw failure("E_ROOM_LOCK");
          // One connection runs one query at a time, also for unawaited calls.
          let tail = Promise.resolve();
          const query = (text, values) => {
            const next = tail.then(() => client.query(text, values));
            tail = next.catch(() => {});
            return next;
          };
          result = await work({
            async get(key) {
              const { rows } = await query(GET, [...room, recordOf(key)]);
              return rows.length === 0 ? undefined : JSON.parse(rows[0].value);
            },
            async put(key, value) {
              assertJson(value);
              const written = await query(PUT, [...room, recordOf(key), JSON.stringify(value)]);
              if (written.rowCount !== 1) throw failure("E_ROOM_WRITE");
            },
          });
        } catch (error) {
          try {
            await client.query("ROLLBACK");
          } catch {
            destroy = true;
          }
          throw error;
        }
        let committed;
        try {
          committed = await client.query("COMMIT");
        } catch (error) {
          // The server may or may not have applied it. Never retried here.
          destroy = true;
          throw failure("E_COMMIT_UNKNOWN", error);
        }
        // PostgreSQL answers ROLLBACK, without an error, for an aborted transaction.
        if (committed.command !== "COMMIT") throw failure("E_NOT_COMMITTED");
        return result;
      } finally {
        // pg removes its pool error listener while destroying a checkout. Keep
        // this guard for the discarded client's lifetime, including late socket events.
        const discard = destroy;
        try { client.release(discard); }
        finally { if (!discard) client.off?.("error", lost); }
      }
    },
  };
}

export function createPgRoomStoragePort({ pool, environment, officeId, roomId, enabled = false, meetingRecordCheck, meetingTaskRecords = false } = {}) {
  if (typeof pool?.connect !== "function") throw new TypeError("An injected pool is required");
  const scope = { environment, officeId, roomId };
  // The port validates the scope and refuses a disabled call before any connect.
  return createRoomStoragePort({ storage: roomBackend(pool, scope), ...scope, enabled, meetingRecordCheck, meetingTaskRecords });
}
