// Transaction programs of the room storage port contract. Portable: the Node
// harness runs them in process, the Durable Object fixture inside workerd.

export const SCOPES = Object.freeze({
  a: Object.freeze({ environment: "test", officeId: "office-syn-a", roomId: "room-syn-a" }),
  b: Object.freeze({ environment: "test", officeId: "office-syn-a", roomId: "room-syn-b" }),
});

async function operations(tx, { ops, abort, swallow, unawaited }) {
  const values = [];
  for (const [method, record, value] of ops) {
    const done = method === "get" ? tx.get(record) : tx.put(record, value);
    if (unawaited) continue;
    const got = await (swallow ? done.catch(() => undefined) : done);
    // A found flag keeps a missing record apart from any stored value.
    values.push(method === "get" ? { found: got !== undefined, value: got ?? null } : null);
  }
  if (abort) throw new Error("Synthetic abort");
  return values;
}

export const PROGRAMS = Object.freeze({
  operations,
  /** Writes, reads its own write, and changes the caller's object after put. */
  async copy(tx, { record, value }) {
    const written = tx.put(record, value);
    // Test values carry a title or items; both are changed after put.
    value.title = "changed after put";
    value.items?.push("after put");
    await written;
    return tx.get(record);
  },
  async increment(tx) {
    const next = (await tx.get("seq") ?? 0) + 1;
    await tx.put("seq", next);
    return next;
  },
  async claim(tx, { record, expectedVersion }) {
    const task = await tx.get(record);
    if (task.version !== expectedVersion) return "conflict";
    await tx.put(record, { ...task, version: task.version + 1 });
    return "claimed";
  },
  /** The idempotency shape of the task model: one key, compared by payload. */
  async idempotent(tx, { record, payload }) {
    const prior = await tx.get(record);
    if (prior !== undefined) return JSON.stringify(prior.payload) === JSON.stringify(payload) ? "replayed" : "mismatch";
    await tx.put("seq", (await tx.get("seq") ?? 0) + 1);
    await tx.put(record, { payload });
    return "committed";
  },
});

/** Fails right after the n-th put of an attempt has been staged. */
export function faultyStorage(storage, failAfterPut) {
  return {
    transaction: work => storage.transaction(tx => {
      let puts = 0;
      return work({
        get: key => tx.get(key),
        async put(key, value) {
          await tx.put(key, value);
          if (++puts === failAfterPut) throw new Error("Synthetic fault after staged put");
        },
      });
    }),
  };
}
