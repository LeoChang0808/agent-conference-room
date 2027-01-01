// Record backends for the optional MCP Events feature (package G). Default off:
// nothing imports this file except the MCP Events modules and their tests.
//
// Both backends give the same `transaction(work)` shape. Inside `work(tx)`:
//   tx.get(key)              -> value | null   (locks the row in PostgreSQL)
//   tx.put(key, value)       -> upsert of a JSON value
//   tx.delete(key)
//   tx.list(prefix, limit[, after]) -> [{ key, value }] ordered by key, keys after `after` only
//   tx.due(prefix, now, limit) -> records whose value is { state: "pending", nextAt <= now } or
//                               { state: "leased", leaseUntil <= now }, locked and skipped if another
//                               worker holds them (FOR UPDATE SKIP LOCKED in PostgreSQL)
//   tx.lock(name)            -> serializes transactions that take the same name
// A thrown error rolls every write back. Keys use only [A-Za-z0-9:._-].

const KEY = /^[A-Za-z0-9:._-]{1,255}$/;
const PREFIX = /^[A-Za-z0-9:._-]{1,255}$/;
const failure = code => Object.assign(new Error(code), { code });
const checkKey = key => { if (typeof key !== "string" || !KEY.test(key)) throw failure("E_EVENTS_KEY"); };
const checkPrefix = prefix => { if (typeof prefix !== "string" || !PREFIX.test(prefix)) throw failure("E_EVENTS_KEY"); };
const checkLimit = limit => { if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw failure("E_EVENTS_LIMIT"); };

/** Values are JSON: a copy goes in, a copy comes out. */
const copy = value => JSON.parse(JSON.stringify(value));
export const isDue = (value, now) => value !== null && typeof value === "object" &&
  ((value.state === "pending" && Number.isSafeInteger(value.nextAt) && value.nextAt <= now) ||
   (value.state === "leased" && Number.isSafeInteger(value.leaseUntil) && value.leaseUntil <= now));

/** In-memory backend for unit tests. Transactions run one at a time. */
export function createMemoryEventsBackend() {
  const records = new Map();
  let chain = Promise.resolve();
  function transaction(work) {
    const run = chain.then(async () => {
      const writes = new Map();
      const read = key => writes.has(key) ? writes.get(key) : (records.has(key) ? records.get(key) : null);
      const visible = prefix => {
        const keys = new Set([...records.keys(), ...writes.keys()]);
        return [...keys].filter(key => key.startsWith(prefix) && read(key) !== null).sort();
      };
      const tx = Object.freeze({
        async get(key) { checkKey(key); const value = read(key); return value === null ? null : copy(value); },
        async put(key, value) { checkKey(key); if (value === null || value === undefined) throw failure("E_EVENTS_VALUE"); writes.set(key, copy(value)); },
        async delete(key) { checkKey(key); writes.set(key, null); },
        async list(prefix, limit, after) {
          checkPrefix(prefix); checkLimit(limit); if (after !== undefined) checkKey(after);
          return visible(prefix).filter(key => after === undefined || key > after).slice(0, limit).map(key => ({ key, value: copy(read(key)) }));
        },
        async due(prefix, now, limit) {
          checkPrefix(prefix); checkLimit(limit);
          return visible(prefix).filter(key => isDue(read(key), now)).slice(0, limit).map(key => ({ key, value: copy(read(key)) }));
        },
        async lock(name) { checkKey(name); },
      });
      const result = await work(tx);
      for (const [key, value] of writes) { if (value === null) records.delete(key); else records.set(key, value); }
      return result;
    });
    chain = run.catch(() => {});
    return run;
  }
  return Object.freeze({ transaction, size: () => records.size });
}
