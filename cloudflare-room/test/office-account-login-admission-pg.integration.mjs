// Shared login admission on a real private PostgreSQL: one limit across both
// methods and two pools, the window boundary, one method per generation, the
// browser value judged after a held gate, duplicate ids, unknown commits, restart.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createPgAccountLoginAdmissionStore } from "../src/office-account-login-admission-pg.mjs";
import { createAccountLoginAdmission } from "../src/office-account-login-admission.mjs";
import { NOW } from "./contracts/account-read-cases.mjs";
import { checkout, query, readOnlyRole } from "./support/account-read-pool.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";

const LOGIN_MS = 300_000;
const unavailable = { code: "E_ACCOUNT_UNAVAILABLE" };
const ADMISSIONS = "account_synthetic.account_login_admissions";
const GENERATIONS = "account_synthetic.account_login_generations";
const sha = value => createHash("sha256").update(value).digest("hex");

/** A pool whose COMMIT can be lost before or after it reaches the server. */
function steerable(pool) {
  const control = { lose: null, onCount: null };
  return Object.assign(control, { pool: { async connect() {
    const client = await pool.connect();
    return { on: (...a) => client.on(...a), off: (...a) => client.off(...a), release: d => client.release(d),
      async query(sql, values) {
        if (sql !== "COMMIT") {
          const result = await client.query(sql, values);
          if (control.onCount && /count\(\*\)/.test(sql)) control.onCount();
          return result;
        }
        if (control.lose === "before") throw new Error("Connection terminated unexpectedly");
        const result = await client.query(sql, values);
        if (control.lose === "after") throw new Error("Connection terminated unexpectedly");
        return result;
      } };
  } } });
}

test("shared login admission on a real PostgreSQL", async t => {
  const cluster = await startCluster();
  const pools = new Set();
  const track = pool => { pools.add(pool); return pool; };
  t.after(async () => {
    try {
      await Promise.all([...pools].map(pool => pool.end()));
    } finally {
      await cluster.remove();
    }
  });
  const admin = track(cluster.admin());
  await query(admin, "CREATE DATABASE office_synthetic_test");
  await admin.end();
  pools.delete(admin);
  let owner = track(cluster.pool(4));
  for (const file of ["read", "admission"]) {
    const schema = await readFile(new URL(`../schema/office-account-${file}-postgres.sql`, import.meta.url), "utf8");
    for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await query(owner, sql);
  }
  // The admission role sees its two tables and nothing of accounts or sessions.
  await query(owner, "CREATE ROLE account_admission NOLOGIN");
  await query(owner, "GRANT USAGE ON SCHEMA account_synthetic TO account_admission");
  await query(owner, `GRANT SELECT, INSERT, DELETE ON ${ADMISSIONS} TO account_admission`);
  await query(owner, `GRANT SELECT, INSERT, UPDATE, DELETE ON ${GENERATIONS} TO account_admission`);

  let raw, stores;
  const connect = () => {
    raw = [track(cluster.pool()), track(cluster.pool())];
    stores = raw.map(pool => steerable(readOnlyRole(pool, "account_admission")));
  };
  connect();
  const service = (via = 0, extra = {}) => createAccountLoginAdmission({
    store: createPgAccountLoginAdmissionStore({ pool: stores[via].pool }), limit: 1000, environment: "test",
    now: () => NOW, enabled: true, ...extra });
  const at = offset => ({ now: () => NOW + offset });
  const ask = (name, method = "google", extra = {}) =>
    ({ method, browserHash: sha(name), bootstrapExpiry: NOW + LOGIN_MS, ...extra });
  const snapshot = async () => ({
    admissions: (await query(owner, `SELECT admission_id, method, browser_hash, expires_at::text AS e FROM ${ADMISSIONS}
      ORDER BY admission_id`)).rows,
    generations: (await query(owner, `SELECT browser_hash, method, expires_at::text AS e FROM ${GENERATIONS}
      ORDER BY browser_hash`)).rows });
  const counts = async () => { const s = await snapshot(); return [s.admissions.length, s.generations.length]; };
  const generation = async name => (await snapshot()).generations.find(row => row.browser_hash === sha(name)) ?? null;
  async function fresh() {
    for (const store of stores) Object.assign(store, { lose: null, onCount: null });
    await query(owner, `TRUNCATE ${ADMISSIONS}, ${GENERATIONS}`);
  }

  await t.test("an admission stores digests, the method and both deadlines", async () => {
    await fresh();
    const result = await service().admit(ask("a", "email"));
    assert.equal(result.status, "admitted");
    assert.match(result.admissionId, /^[0-9a-f-]{36}$/);
    assert.equal(result.expiresAt, NOW + LOGIN_MS);
    assert.deepEqual(await snapshot(), {
      admissions: [{ admission_id: result.admissionId, method: "email", browser_hash: sha("a"), e: String(NOW + LOGIN_MS) }],
      generations: [{ browser_hash: sha("a"), method: "email", e: String(NOW + LOGIN_MS) }] });
  });

  await t.test("two pools admit exactly the shared limit across both methods, and refusals write nothing", async () => {
    await fresh();
    const limit = { limit: 4 };
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
      service(i % 2, limit).admit(ask("b" + i, i % 3 ? "google" : "email"))));
    const statuses = results.map(r => r.status);
    assert.equal(statuses.filter(s => s === "admitted").length, 4, statuses.join());
    assert.equal(statuses.filter(s => s === "limited").length, 8, statuses.join());
    const after = await snapshot();
    assert.deepEqual([after.admissions.length, after.generations.length], [4, 4]);
    const admittedIds = results.filter(r => r.status === "admitted").map(r => r.admissionId).sort();
    assert.deepEqual(after.admissions.map(row => row.admission_id), admittedIds);
    // A further refusal of either method changes nothing.
    for (const method of ["google", "email"]) {
      assert.deepEqual(await service(1, limit).admit(ask("late-" + method, method)), { status: "limited" });
    }
    assert.deepEqual(await snapshot(), after);
  });

  await t.test("the window is shared: limited at +299999, admitted at +300000", async () => {
    await fresh();
    const one = { limit: 1 };
    assert.equal((await service(0, one).admit(ask("w0", "google"))).status, "admitted");
    const late = offset => service(1, { ...one, ...at(offset) })
      .admit(ask("w" + offset, "email", { bootstrapExpiry: NOW + offset + LOGIN_MS }));
    assert.deepEqual(await late(299_999), { status: "limited" });
    assert.deepEqual(await counts(), [1, 1]);
    assert.equal((await late(300_000)).status, "admitted");
  });

  await t.test("one browser generation belongs to one method until it expires", async () => {
    await fresh();
    // A browser value from an instance running ahead within the skew outlives its first generation.
    const bootstrapExpiry = NOW + LOGIN_MS + 50_000;
    const first = await service(0).admit(ask("g", "google", { bootstrapExpiry }));
    assert.deepEqual([first.status, first.expiresAt], ["admitted", NOW + LOGIN_MS]);
    const before = await snapshot();
    for (const offset of [0, 1000, 299_999]) {
      assert.deepEqual(await service(offset % 2, at(offset)).admit(ask("g", "email", { bootstrapExpiry })),
        { status: "busy" }, String(offset));
    }
    assert.deepEqual(await snapshot(), before);
    // The same method is admitted again, takes a slot, and does not extend the generation.
    const again = await service(1, at(1000)).admit(ask("g", "google", { bootstrapExpiry }));
    assert.deepEqual([again.status, again.expiresAt], ["admitted", NOW + LOGIN_MS]);
    assert.equal((await generation("g")).e, String(NOW + LOGIN_MS));
    // After expiry the other method may bind it, but never past the browser value.
    const other = await service(0, at(LOGIN_MS)).admit(ask("g", "email", { bootstrapExpiry }));
    assert.deepEqual([other.status, other.expiresAt], ["admitted", bootstrapExpiry]);
    assert.deepEqual((await generation("g")), { browser_hash: sha("g"), method: "email", e: String(bootstrapExpiry) });
    assert.deepEqual(await service(1, at(LOGIN_MS + 1)).admit(ask("g", "google", { bootstrapExpiry })), { status: "busy" });
    // At the browser value's expiry nothing more is admitted for it.
    assert.deepEqual(await service(1, at(LOGIN_MS + 50_000)).admit(ask("g", "google", { bootstrapExpiry })),
      { status: "stale" });
    assert.deepEqual(await counts(), [3, 1]);
  });

  await t.test("concurrent admissions of one browser by both methods bind one method", async () => {
    await fresh();
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) =>
      service(i % 2).admit(ask("c", i % 4 < 2 ? "google" : "email"))));
    const bound = (await generation("c")).method;
    results.forEach((result, i) => {
      const method = i % 4 < 2 ? "google" : "email";
      assert.equal(result.status, method === bound ? "admitted" : "busy", `${i} ${method} ${bound}`);
    });
    assert.deepEqual(await counts(), [4, 1]);
  });

  await t.test("the store itself refuses to rebind or extend a live generation", async () => {
    await fresh();
    await service().admit(ask("guard", "google"));
    const before = await snapshot();
    const store = createPgAccountLoginAdmissionStore({ pool: stores[0].pool });
    for (const [method, expiresAt] of [["email", NOW + 1000], ["google", NOW + LOGIN_MS + 1]]) {
      const write = { at: NOW, method, admissionId: "guard-" + method, slotExpiresAt: NOW + LOGIN_MS, expiresAt,
        staleBefore: NOW - 60_000 };
      await assert.rejects(store.admit({ environment: "test", browserHash: sha("guard") },
        async () => ({ value: "admitted", write })), /not written/);
    }
    assert.deepEqual(await snapshot(), before);
  });

  await t.test("a generation never outlives the browser value", async () => {
    await fresh();
    const result = await service().admit(ask("short", "email", { bootstrapExpiry: NOW + 100_000 }));
    assert.deepEqual([result.status, result.expiresAt], ["admitted", NOW + 100_000]);
    assert.equal((await generation("short")).e, String(NOW + 100_000));
    // The slot still counts for the whole window.
    assert.equal((await snapshot()).admissions[0].e, String(NOW + LOGIN_MS));
  });

  /** Holds this environment's shared gate in another session; run() starts once a waiter queues. */
  async function heldGate(run, atRelease) {
    const gate = await checkout(owner);
    const waiters = async () => Number((await query(owner,
      "SELECT count(*)::text AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted")).rows[0].n);
    try {
      await gate.client.query("BEGIN");
      await gate.client.query("SELECT pg_advisory_xact_lock(hashtext('account_synthetic.login_admission'), hashtext('test'))");
      const pending = run();
      for (let i = 0; i < 500 && await waiters() === 0; i++) await delay(10);
      assert.equal(await waiters(), 1, "the admission did not wait for the gate");
      atRelease();
      await gate.client.query("COMMIT");
      return await pending;
    } finally {
      gate.done();
    }
  }

  await t.test("a browser value that expires while the gate is held admits nothing", async () => {
    await fresh();
    let clock = NOW;
    const timed = { now: () => clock };
    assert.deepEqual(await heldGate(() => service(0, timed).admit(ask("held", "email")),
      () => { clock = NOW + LOGIN_MS; }), { status: "stale" });
    assert.deepEqual(await counts(), [0, 0]);
    // One millisecond before its expiry it is admitted, stamped after the wait.
    clock = NOW;
    const live = await heldGate(() => service(1, timed).admit(ask("held2", "google")), () => { clock = NOW + LOGIN_MS - 1; });
    assert.deepEqual([live.status, live.expiresAt], ["admitted", NOW + LOGIN_MS]);
    assert.equal((await snapshot()).admissions[0].e, String(NOW + LOGIN_MS - 1 + LOGIN_MS));
  });

  await t.test("a browser value that expires during the count admits nothing", async () => {
    await fresh();
    let clock = NOW;
    const timed = { now: () => clock };
    stores[0].onCount = () => { clock = NOW + LOGIN_MS; };
    assert.deepEqual(await service(0, timed).admit(ask("counted", "email")), { status: "stale" });
    assert.deepEqual(await counts(), [0, 0]);
    // A live value is stamped with the instant after the count, not before it.
    clock = NOW;
    stores[0].onCount = () => { clock = NOW + 1234; };
    const live = await service(0, timed).admit(ask("counted2", "google"));
    assert.deepEqual([live.status, live.expiresAt], ["admitted", NOW + LOGIN_MS]);
    assert.equal((await snapshot()).admissions[0].e, String(NOW + 1234 + LOGIN_MS));
  });

  await t.test("a duplicate admission id fails closed and writes nothing", async () => {
    await fresh();
    const fixed = { newAdmissionId: () => "fixed-admission-id" };
    assert.equal((await service(0, fixed).admit(ask("d1"))).status, "admitted");
    const before = await snapshot();
    await assert.rejects(service(1, fixed).admit(ask("d2", "email")), unavailable);
    assert.deepEqual(await snapshot(), before);
    assert.equal(await generation("d2"), null);
  });

  await t.test("an unknown commit fails closed", async () => {
    for (const lose of ["before", "after"]) {
      await fresh();
      stores[0].lose = lose;
      await assert.rejects(service().admit(ask("u", "google")), unavailable);
      stores[0].lose = null;
      // Either nothing was admitted, or the generation exists and holds its method.
      assert.deepEqual(await counts(), lose === "before" ? [0, 0] : [1, 1], lose);
      assert.equal((await service(1).admit(ask("u", "email"))).status, lose === "before" ? "admitted" : "busy", lose);
    }
  });

  await t.test("a gate held past the deadline is unavailable and writes nothing", async () => {
    await fresh();
    const gate = await checkout(owner);
    try {
      await gate.client.query("BEGIN");
      await gate.client.query("SELECT pg_advisory_xact_lock(hashtext('account_synthetic.login_admission'), hashtext('test'))");
      await assert.rejects(service(0, { timeoutMs: 200 }).admit(ask("t")), unavailable);
    } finally {
      await gate.client.query("ROLLBACK");
      gate.done();
    }
    await delay(300);
    assert.deepEqual(await counts(), [0, 0]);
  });

  await t.test("expired slots and generations are removed by the next admission or a purge", async () => {
    for (const trigger of ["admit", "purge"]) {
      await fresh();
      await service().admit(ask("old"));
      const run = async offset => trigger === "purge" ? service(0, at(offset)).purge()
        : service(0, at(offset)).admit(ask("new" + offset, "email", { bootstrapExpiry: NOW + offset + LOGIN_MS }));
      await run(359_999);
      assert.notEqual(await generation("old"), null, trigger);
      await run(360_000);
      assert.equal(await generation("old"), null, trigger);
      const old = (await snapshot()).admissions.filter(row => row.browser_hash === sha("old"));
      assert.deepEqual(old, [], trigger);
    }
  });

  await t.test("slots and generations survive a restart", async () => {
    await fresh();
    const two = { limit: 2 };
    await service(0, two).admit(ask("r1", "google"));
    await service(1, two).admit(ask("r2", "email"));
    await Promise.all([...pools].map(pool => pool.end()));
    pools.clear();
    cluster.restart();
    owner = track(cluster.pool(4));
    connect();
    assert.deepEqual(await service(0, two).admit(ask("r3", "google")), { status: "limited" });
    assert.deepEqual(await service(1).admit(ask("r1", "email")), { status: "busy" });
    assert.equal((await service(1).admit(ask("r2", "email"))).status, "admitted");
  });

  await t.test("the admission role reaches only its tables, and nothing is left open", async () => {
    for (const sql of ["SELECT 1 FROM account_synthetic.accounts", "SELECT 1 FROM account_synthetic.account_sessions",
      `UPDATE ${ADMISSIONS} SET expires_at = 1`, `TRUNCATE ${GENERATIONS}`]) {
      await assert.rejects(query(readOnlyRole(raw[0], "account_admission"), sql), { code: "42501" }, sql);
    }
    for (const sql of [`INSERT INTO ${ADMISSIONS} VALUES ('test', 'x', 'link', '${sha("x")}', 1)`,
      `INSERT INTO ${ADMISSIONS} VALUES ('production', 'x', 'email', '${sha("x")}', 1)`,
      `INSERT INTO ${GENERATIONS} VALUES ('test', 'ABC', 'email', 1)`]) {
      await assert.rejects(query(owner, sql), { code: "23514" }, sql);
    }
    const open = await query(owner, `SELECT count(*)::text AS n FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid() AND state <> 'idle'`);
    assert.equal(open.rows[0].n, "0");
  });
});
