// Test only: checkouts that are safe with node-postgres. It emits "error" on a
// checked out client whose connection drops, and an unheard one ends the process.

/** Keeps a listener while checked out; a destroyed client keeps it for late events. */
export async function checkout(pool) {
  const client = await pool.connect();
  const lost = () => {};
  client.on?.("error", lost);
  return {
    client,
    done(destroy = false) {
      if (!destroy) client.off?.("error", lost);
      client.release(destroy);
    },
  };
}

export async function query(pool, sql, values) {
  const { client, done } = await checkout(pool);
  let failed = true;
  try {
    const result = await client.query(sql, values);
    failed = false;
    return result;
  } finally {
    done(failed);
  }
}

/** Every connection of this pool runs as a role that may only read. */
export function readOnlyRole(pool, role = "account_reader") {
  return { async connect() {
    const { client, done } = await checkout(pool);
    try {
      await client.query("SET ROLE " + role);
    } catch (error) {
      done(true);
      throw error;
    }
    // The caller owns the client now and releases it itself.
    return {
      query: (sql, values) => client.query(sql, values),
      on: (...args) => client.on?.(...args),
      off: (...args) => client.off?.(...args),
      release: destroy => done(destroy),
    };
  } };
}
