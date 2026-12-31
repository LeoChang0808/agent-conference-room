// The shared port contract and the PostgreSQL specific checks on a real, private,
// synthetic database. Needs ROOM_PG_BIN and a non-root user.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createPgRoomStoragePort } from "../src/office-room-storage-pg.mjs";
import { CASES } from "./contracts/room-storage-port-cases.mjs";
import { PROGRAMS, SCOPES } from "./contracts/room-storage-port-programs.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";

const KEY = /^office:v2:test:([^:]+):([^:]+):(.+)$/;
const ROOM_A = "office:v2:test:office-syn-a:room-syn-a:";

async function query(pool, sql, values) {
  const client = await pool.connect();
  try {
    return await client.query(sql, values);
  } finally {
    client.release();
  }
}

/** A pool whose clients report each query to `after`, which may throw. */
function observed(pool, after) {
  return {
    async connect() {
      const client = await pool.connect();
      return {
        on: (...args) => client.on(...args),
        off: (...args) => client.off(...args),
        release: destroy => client.release(destroy),
        async query(sql, values) {
          const result = await client.query(sql, values);
          await after(sql, client);
          return result;
        },
      };
    },
  };
}

test("room storage on a real PostgreSQL", async t => {
  const cluster = await startCluster();
  const admin = cluster.admin();
  let pools = [];
  t.after(async () => {
    try {
      const results = await Promise.allSettled(pools.map(pool => pool.end()));
      const errors = results.filter(result => result.status === "rejected").map(result => result.reason);
      if (errors.length) throw new AggregateError(errors, "Could not close PostgreSQL test pools");
    } finally {
      await cluster.remove();
    }
  });
  try {
    await query(admin, "CREATE DATABASE office_synthetic_test");
  } finally {
    await admin.end();
  }

  pools = [cluster.pool(), cluster.pool()];
  const schema = await readFile(new URL("../schema/office-room-storage-postgres.sql", import.meta.url), "utf8");
  const statements = schema.replace(/^\s*--.*$/gm, "").split(";").map(sql => sql.trim()).filter(Boolean);
  for (const sql of statements) await query(pools[0], sql);
  // Harness only: keys the schema cannot hold, such as old v1 names.
  await query(pools[0], "CREATE TABLE office_synthetic.harness_outside (key text PRIMARY KEY, value json NOT NULL)");
  const raw = (sql, values) => query(pools[0], sql, values);
  const clear = async () => {
    for (const table of ["room_records", "room_anchors", "harness_outside"]) await raw("DELETE FROM office_synthetic." + table);
  };

  const open = (pool, room = "a", enabled = true) => createPgRoomStoragePort({ pool, ...SCOPES[room], enabled });
  const driver = {
    async run(via, room, program, args, { failAfterPut, enabled = true } = {}) {
      let puts = 0;
      const pool = observed(pools[via], sql => {
        if (sql.startsWith("INSERT INTO office_synthetic.room_records") && ++puts === failAfterPut) {
          throw new Error("Synthetic fault after staged put");
        }
      });
      try {
        const result = await open(pool, room, enabled).transaction(tx => PROGRAMS[program](tx, structuredClone(args)));
        return { ok: true, result, isolate: "pool-" + via };
      } catch (error) {
        return { ok: false, error: error.code ?? error.message, isolate: "pool-" + via };
      }
    },
    async probe(scope) {
      try {
        createPgRoomStoragePort({ pool: pools[0], ...scope, enabled: true });
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error.message };
      }
    },
    async seed(entries) {
      for (const [key, value] of Object.entries(entries)) {
        const [, office, room, record] = KEY.exec(key) ?? [];
        if (!record) {
          await raw("INSERT INTO office_synthetic.harness_outside VALUES ($1, $2::json)", [key, JSON.stringify(value)]);
          continue;
        }
        await raw("INSERT INTO office_synthetic.room_anchors VALUES ('test', $1, $2) ON CONFLICT DO NOTHING", [office, room]);
        await raw(`INSERT INTO office_synthetic.room_records VALUES ('test', $1, $2, $3, $4::json)
          ON CONFLICT (environment, office_id, room_id, record) DO UPDATE SET value = EXCLUDED.value`,
        [office, room, record, JSON.stringify(value)]);
      }
    },
    async snapshot() {
      const { rows } = await raw(`SELECT 'office:v2:' || environment || ':' || office_id || ':' || room_id || ':' || record AS key,
        value::text AS value FROM office_synthetic.room_records
        UNION ALL SELECT key, value::text FROM office_synthetic.harness_outside`);
      return Object.fromEntries(rows.map(row => [row.key, JSON.parse(row.value)]));
    },
    async restart() {
      for (const pool of pools) await pool.end();
      cluster.restart();
      pools = [cluster.pool(), cluster.pool()];
    },
  };

  for (const [name, run] of CASES) {
    await t.test("contract: " + name, async () => {
      await clear();
      await run(driver);
    });
  }

  const stored = async () => Object.keys(await driver.snapshot()).sort();
  /** No connection is left inside a transaction or still holding the room lock. */
  async function assertClean() {
    const { rows } = await raw(`SELECT count(*)::text AS n FROM pg_stat_activity
      WHERE datname = current_database() AND state LIKE 'idle in transaction%'`);
    assert.equal(rows[0].n, "0");
    await open(pools[1]).transaction(tx => tx.get("seq"));
  }

  await t.test("JSON values come back exactly and lossy values are refused", async () => {
    await clear();
    const values = [null, false, 0, "", [], {}, { z: 1, a: [null, { "__proto__x": 2 }] }, Number.MAX_SAFE_INTEGER, -1.5e-300,
      1e300, "會議 \u0000 \ud800 \n \"'\\ ); DROP SCHEMA office_synthetic; --"];
    for (const [index, value] of values.entries()) {
      await open(pools[0]).transaction(tx => tx.put("inbox:dot:" + (index + 1), value));
      const back = await open(pools[1]).transaction(tx => tx.get("inbox:dot:" + (index + 1)));
      assert.deepEqual(back, value);
      assert.equal(JSON.stringify(back), JSON.stringify(value));
    }
    assert.equal(await open(pools[0]).transaction(tx => tx.get("inbox:dot:999")), undefined);
    // The longest record name the port allows fits the primary key.
    const longest = "task:" + "a".repeat(2048 - ROOM_A.length - 5);
    await open(pools[0]).transaction(async tx => assert.equal(await tx.get(longest), undefined));
    await open(pools[0]).transaction(tx => tx.put("grant:grant-syn-" + "a".repeat(2048 - ROOM_A.length - 16),
      { kind: "agent", seat: "dot", expiresAt: 2000000000000, revoked: false }));
    const before = await stored();
    const cycle = {};
    cycle.self = cycle;
    for (const value of [NaN, Infinity, -0, 1n, new Date(0), new Map(), new Set(), { a: undefined }, [undefined],
      new Array(1), Object.assign([1], { extra: 1 }), /x/, new Uint8Array(1), cycle]) {
      await assert.rejects(open(pools[0]).transaction(async tx => {
        await tx.put("seq", 1);
        await tx.put("audit-seq", value);
      }), TypeError);
    }
    assert.deepEqual(await stored(), before);
  });

  await t.test("a failed statement rolls the whole transaction back and frees the connection", async () => {
    await clear();
    await raw(`CREATE FUNCTION office_synthetic.fault() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN IF NEW.record = 'audit-seq' THEN RAISE EXCEPTION 'synthetic fault'; END IF; RETURN NEW; END $$`);
    await raw("CREATE TRIGGER fault BEFORE INSERT ON office_synthetic.room_records FOR EACH ROW EXECUTE FUNCTION office_synthetic.fault()");
    try {
      for (let attempt = 0; attempt < 10; attempt++) {
        await assert.rejects(open(pools[0]).transaction(async tx => {
          await tx.put("seq", 1);
          await tx.put("audit-seq", 2).catch(() => {});
        }), /synthetic fault/);
      }
      assert.deepEqual(await stored(), []);
      await assertClean();
    } finally {
      await raw("DROP TRIGGER fault ON office_synthetic.room_records");
    }
  });

  await t.test("a commit that the server rejects is reported as unknown and writes nothing", async () => {
    await clear();
    await raw("CREATE CONSTRAINT TRIGGER fault AFTER INSERT ON office_synthetic.room_records DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION office_synthetic.fault()");
    try {
      let runs = 0;
      await assert.rejects(open(pools[0]).transaction(async tx => {
        runs++;
        await tx.put("audit-seq", 1);
      }), { code: "E_COMMIT_UNKNOWN" });
      assert.equal(runs, 1);
      assert.deepEqual(await stored(), []);
      await assertClean();
    } finally {
      await raw("DROP TRIGGER fault ON office_synthetic.room_records");
    }
  });

  await t.test("a lost commit reply is not retried, although the write is durable", async () => {
    await clear();
    let runs = 0;
    const pool = observed(pools[0], sql => { if (sql === "COMMIT") throw new Error("Synthetic lost reply"); });
    await assert.rejects(open(pool).transaction(async tx => {
      runs++;
      await tx.put("seq", (await tx.get("seq") ?? 0) + 1);
    }), { code: "E_COMMIT_UNKNOWN" });
    assert.equal(runs, 1);
    assert.equal((await driver.snapshot())[ROOM_A + "seq"], 1);
    await assertClean();
  });

  await t.test("a connection terminated mid transaction commits nothing and the pool recovers", async () => {
    await clear();
    const pool = observed(pools[0], async (sql, client) => {
      if (!sql.startsWith("INSERT INTO office_synthetic.room_records")) return;
      const { rows } = await client.query("SELECT pg_backend_pid()::text AS pid");
      await query(pools[1], "SELECT pg_terminate_backend($1::int, 5000)", [rows[0].pid]);
    });
    for (let attempt = 0; attempt < 6; attempt++) {
      await assert.rejects(open(pool).transaction(tx => tx.put("seq", attempt)));
    }
    assert.deepEqual(await stored(), []);
    await assertClean();
    await open(pools[0]).transaction(tx => tx.put("seq", 9));
    assert.deepEqual(await stored(), [ROOM_A + "seq"]);
  });

  await t.test("a room waits for its own lock only", async () => {
    await clear();
    await open(pools[0]).transaction(tx => tx.put("seq", 0));
    const holder = await pools[0].connect();
    const backendPid = async client => (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    let waiting;
    try {
      const holderPid = await backendPid(holder);
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM office_synthetic.room_anchors WHERE room_id = 'room-syn-a' FOR UPDATE");

      let waiterPid;
      const waiterPool = observed(pools[1], async (sql, client) => {
        if (sql.startsWith("BEGIN")) waiterPid = await backendPid(client);
      });
      waiting = open(waiterPool).transaction(tx => tx.get("seq"));
      // Observe rejection immediately while the other two connections are active.
      void waiting.catch(() => {});

      const deadline = performance.now() + 4000;
      async function assertBlocked() {
        while (performance.now() < deadline) {
          if (waiterPid) {
            const { rows } = await holder.query(
              "SELECT (pg_backend_pid() = ANY(pg_blocking_pids($1)))::text AS blocked", [waiterPid]);
            if (rows[0].blocked === "true") return;
          }
          await delay(20);
        }
        assert.fail("Room A waiter did not report the holder as its PostgreSQL blocker");
      }

      await assertBlocked();
      const roomB = observed(pools[1], async (sql, client) => {
        if (!sql.startsWith("BEGIN")) return;
        assert.equal(new Set([holderPid, waiterPid, await backendPid(client)]).size, 3);
      });
      await open(roomB, "b").transaction(tx => tx.put("seq", 1));
      await assertBlocked();
      await holder.query("UPDATE office_synthetic.room_records SET value = '5' WHERE room_id = 'room-syn-a'");
      await holder.query("COMMIT");
      assert.equal(await waiting, 5);
    } finally {
      // Destroy the holder if the test failed while holding an open transaction.
      holder.release(true);
      await waiting?.catch(() => {});
    }
  });
});
