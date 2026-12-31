// The shared login admission wired into the Google open and the Email send on a
// real private PostgreSQL: one limit across both methods and two pools, no shared
// row when the method refuses, deadlines judged after held locks, one method per
// browser value, purge under the shared gate, unknown commits, restart.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createPgAccountEmailStore } from "../src/office-account-email-pg.mjs";
import { createAccountEmailLogin } from "../src/office-account-email.mjs";
import { createPgAccountLoginAdmissionStore } from "../src/office-account-login-admission-pg.mjs";
import { createAccountLoginAdmission } from "../src/office-account-login-admission.mjs";
import { createPgAccountOidcStore } from "../src/office-account-oidc-pg.mjs";
import { createAccountGoogleLogin } from "../src/office-account-oidc.mjs";
import { NOW } from "./contracts/account-read-cases.mjs";
import { LOGIN, ORIGIN, SECRET, sha, syntheticProvider } from "./support/account-oidc.mjs";
import { checkout, query, readOnlyRole } from "./support/account-read-pool.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";

const LOGIN_MS = 300_000;
const KEY = "k".repeat(43);
const S = name => "account_synthetic.account_login_" + name;
const O = name => "account_synthetic.account_oidc_" + name;
const E = name => "account_synthetic.account_email_" + name;
const TABLES = [S("admissions"), S("generations"), O("logins"), O("admissions"), E("generations"), E("challenges"),
  E("limits")];
const SHARED_GATE = "SELECT pg_advisory_xact_lock(hashtext('account_synthetic.login_admission'), hashtext('test'))";
const OIDC_GATE = "SELECT pg_advisory_xact_lock(hashtext('account_synthetic.oidc_open'), hashtext('test'))";

/** A pool whose COMMIT can be lost before or after it reaches the server. */
function steerable(pool) {
  const control = { lose: null };
  return Object.assign(control, { pool: { async connect() {
    const client = await pool.connect();
    return { on: (...a) => client.on(...a), off: (...a) => client.off(...a), release: d => client.release(d),
      async query(sql, values) {
        if (sql !== "COMMIT") return client.query(sql, values);
        if (control.lose === "before") throw new Error("Connection terminated unexpectedly");
        const result = await client.query(sql, values);
        if (control.lose === "after") throw new Error("Connection terminated unexpectedly");
        return result;
      } };
  } } });
}

test("shared login admission wired into Google and Email on a real PostgreSQL", async t => {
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
  for (const file of ["read", "signin", "oidc", "email", "admission"]) {
    const schema = await readFile(new URL(`../schema/office-account-${file}-postgres.sql`, import.meta.url), "utf8");
    for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await query(owner, sql);
  }
  // One login role with exactly the grants the three stores already need.
  await query(owner, "CREATE ROLE account_login NOLOGIN");
  await query(owner, "GRANT USAGE ON SCHEMA account_synthetic TO account_login");
  await query(owner, `GRANT SELECT, INSERT, UPDATE, DELETE ON ${O("logins")}, ${E("generations")}, ${E("challenges")},
    ${S("generations")} TO account_login`);
  await query(owner, `GRANT SELECT, INSERT, DELETE ON ${O("admissions")}, ${E("limits")}, ${S("admissions")} TO account_login`);

  let raw, stores;
  const connect = () => {
    raw = [track(cluster.pool()), track(cluster.pool())];
    stores = raw.map(pool => steerable(readOnlyRole(pool, "account_login")));
  };
  connect();
  const provider = syntheticProvider();
  const mail = { sent: [] };
  const deliver = async message => { mail.sent.push(message); return true; };
  const google = (via = 0, extra = {}) => createAccountGoogleLogin({
    store: createPgAccountOidcStore({ pool: stores[via].pool, sharedAdmission: true }), provider, ...LOGIN,
    sharedAdmission: { limit: 1000 }, ...extra });
  // Same signing secret and origin as Google: one browser value serves both methods.
  const email = (via = 0, extra = {}) => createAccountEmailLogin({
    store: createPgAccountEmailStore({ pool: stores[via].pool, sharedAdmission: true }), deliver, key: KEY,
    secret: SECRET, origin: ORIGIN, environment: "test", now: () => NOW, enabled: true,
    sharedAdmission: { limit: 1000 }, ...extra });
  const count = async (table, where = "true") => Number((await query(owner,
    `SELECT count(*)::text AS n FROM ${table} WHERE ${where}`)).rows[0].n);
  const counts = async () => Promise.all(TABLES.map(table => count(table)));
  const fresh = async () => {
    stores.forEach(s => { s.lose = null; });
    mail.sent.length = 0;
    await query(owner, `TRUNCATE ${TABLES.join(", ")}`);
  };
  const browser = async () => (await google().bootstrap()).browser;
  const challenges = async b => count(E("challenges"), `browser_hash = '${sha(b)}'`);

  await t.test("both methods on two pools fill exactly the shared limit", async () => {
    await fresh();
    const limit = { sharedAdmission: { limit: 4 } };
    const browsers = await Promise.all(Array.from({ length: 12 }, browser));
    const results = await Promise.all(browsers.map((b, i) => i % 2 === 0
      ? google(i % 4 === 0 ? 0 : 1, limit).start({ browser: b }).then(r => r.status)
      : email(i % 4 === 1 ? 0 : 1, limit).send({ browser: b, email: `u${i}@example.invalid` }).then(r => r.status)));
    const opened = results.filter(s => s === "opened").length;
    const issued = await count(E("challenges"));
    assert.equal(opened + issued, 4);
    assert.equal(await count(S("admissions")), 4);
    assert.equal(await count(S("admissions"), "method = 'google'"), opened);
    assert.equal(await count(S("admissions"), "method = 'email'"), issued);
    assert.equal(await count(O("admissions")), opened);
    assert.equal(results.filter(s => s === "limited").length, 6 - opened);
    // A shared refusal spends no Email budget either.
    assert.equal(await count(E("limits")), issued);
    assert.equal(mail.sent.length, issued);
    // The window counts both methods: one more of either is refused.
    assert.deepEqual(await google(0, limit).start({ browser: await browser() }), { status: "limited" });
    const late = await browser();
    await email(1, limit).send({ browser: late, email: "late@example.invalid" });
    assert.equal(await challenges(late), 0);
    assert.equal(await count(S("admissions")), 4);
  });

  await t.test("a method refusal after the shared gate leaves no shared row", async () => {
    await fresh();
    const b = await browser();
    assert.equal((await google(0).start({ browser: b })).status, "opened");
    // The shared gate admits the same method again; Google itself refuses a pending state.
    assert.deepEqual(await google(1).start({ browser: b }), { status: "busy" });
    assert.deepEqual(await counts(), [1, 1, 1, 1, 0, 0, 0]);
    // Google's own limit refuses after the shared gate admitted.
    assert.deepEqual(await google(0, { admissionLimit: 1 }).start({ browser: await browser() }), { status: "limited" });
    assert.deepEqual(await counts(), [1, 1, 1, 1, 0, 0, 0]);
    // Email's own address limit (3 sends) refuses the fourth send after the shared gate admitted.
    const c = await browser();
    for (let i = 0; i < 4; i++) await email(i % 2).send({ browser: c, email: "same@example.invalid" });
    assert.equal(mail.sent.length, 3);
    assert.equal(await count(S("admissions"), "method = 'email'"), 3);
    assert.equal(await count(E("limits")), 3);
  });

  /** Holds a lock in another session; run() starts once a waiter queues. */
  async function held(lock, run, atRelease) {
    const gate = await checkout(owner);
    const waiters = async () => Number((await query(owner,
      "SELECT count(*)::text AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted")).rows[0].n);
    try {
      await gate.client.query("BEGIN");
      await gate.client.query(lock);
      const pending = run();
      for (let i = 0; i < 500 && await waiters() === 0; i++) await delay(10);
      assert.equal(await waiters(), 1, "the request did not wait for the lock");
      atRelease();
      await gate.client.query("COMMIT");
      return await pending;
    } finally {
      gate.done();
    }
  }

  await t.test("a browser value that expires during a held lock writes nothing anywhere", async () => {
    await fresh();
    let clock = NOW;
    const timed = { now: () => clock };
    const g = await browser();
    assert.deepEqual(await held(SHARED_GATE, () => google(0, timed).start({ browser: g }),
      () => { clock = NOW + LOGIN_MS; }), { status: "stale" });
    clock = NOW;
    const g2 = await browser();
    // Waiting on Google's own gate, with the shared gate already taken.
    assert.deepEqual(await held(OIDC_GATE, () => google(1, timed).start({ browser: g2 }),
      () => { clock = NOW + LOGIN_MS; }), { status: "stale" });
    clock = NOW;
    const e = await browser();
    assert.deepEqual(await held(SHARED_GATE, () => email(0, timed).send({ browser: e, email: "held@example.invalid" }),
      () => { clock = NOW + LOGIN_MS; }), { status: "accepted" });
    assert.deepEqual(await counts(), [0, 0, 0, 0, 0, 0, 0]);
    assert.equal(mail.sent.length, 0);
    // One millisecond before expiry both admit, stamped at the instant read after the wait.
    clock = NOW;
    const g3 = await browser();
    assert.equal((await held(SHARED_GATE, () => google(0, timed).start({ browser: g3 }),
      () => { clock = NOW + LOGIN_MS - 1; })).status, "opened");
    const row = (await query(owner, `SELECT expires_at::text AS e FROM ${S("generations")}`)).rows[0];
    assert.equal(row.e, String(NOW + LOGIN_MS));
    assert.equal(await count(S("admissions"), `expires_at = ${NOW + LOGIN_MS - 1 + LOGIN_MS}`), 1);
  });

  await t.test("one browser value serves one method across both, in either order", async () => {
    await fresh();
    const a = await browser();
    assert.equal((await google(0).start({ browser: a })).status, "opened");
    assert.deepEqual(await email(1).send({ browser: a, email: "a@example.invalid" }), { status: "accepted" });
    assert.equal(await challenges(a), 0);
    assert.equal(await count(E("limits")), 0);
    assert.equal(mail.sent.length, 0);
    const b = await browser();
    await email(0).send({ browser: b, email: "b@example.invalid" });
    assert.equal(await challenges(b), 1);
    assert.deepEqual(await google(1).start({ browser: b }), { status: "busy" });
    assert.equal(await count(O("logins"), `browser_hash = '${sha(b)}'`), 0);
    assert.deepEqual(await counts(), [2, 2, 1, 1, 1, 1, 1]);
    // Once the generation has expired, the other method may bind the same digest's value.
    // (The browser value itself expires with it, so a live value cannot switch.)
    assert.deepEqual(await google(1, { now: () => NOW + LOGIN_MS }).start({ browser: b }), { status: "stale" });
  });

  await t.test("purge of shared rows waits for the shared gate", async () => {
    await fresh();
    await google(0).start({ browser: await browser() });
    const admission = createAccountLoginAdmission({ store: createPgAccountLoginAdmissionStore({ pool: stores[1].pool }),
      limit: 10, environment: "test", now: () => NOW + 3 * LOGIN_MS, enabled: true });
    let done = false;
    await held(SHARED_GATE, () => admission.purge().then(() => { done = true; }), () => {
      assert.equal(done, false);
    });
    assert.equal(done, true);
    assert.equal(await count(S("admissions")), 0);
    assert.equal(await count(S("generations")), 0);
  });

  await t.test("an unknown commit answers nothing, and both gates commit or roll back together", async () => {
    await fresh();
    stores[0].lose = "before";
    await assert.rejects(google(0).start({ browser: await browser() }));
    const lost = await browser();
    await email(0).send({ browser: lost, email: "lost@example.invalid" }).catch(() => {});
    assert.equal(mail.sent.length, 0);
    assert.deepEqual(await counts(), [0, 0, 0, 0, 0, 0, 0]);
    stores[0].lose = "after";
    await assert.rejects(google(0).start({ browser: await browser() }));
    await email(0).send({ browser: await browser(), email: "after@example.invalid" }).catch(() => {});
    // Committed but unanswered: no location and no code went out, yet both sides agree.
    assert.equal(mail.sent.length, 0);
    assert.deepEqual(await counts(), [2, 2, 1, 1, 1, 1, 1]);
    stores[0].lose = null;
  });

  await t.test("the shared rows survive a restart", async () => {
    await fresh();
    const two = { sharedAdmission: { limit: 2 } };
    const a = await browser(), b = await browser();
    assert.equal((await google(0, two).start({ browser: a })).status, "opened");
    await email(1, two).send({ browser: b, email: "r@example.invalid" });
    await Promise.all([...pools].map(pool => pool.end()));
    pools.clear();
    cluster.restart();
    owner = track(cluster.pool(4));
    connect();
    assert.deepEqual(await google(0, two).start({ browser: await browser() }), { status: "limited" });
    assert.deepEqual(await google(1).start({ browser: b }), { status: "busy" });
    await email(0).send({ browser: a, email: "r2@example.invalid" });
    assert.equal(await challenges(a), 0);
  });

  await t.test("nothing is left open", async () => {
    const open = await query(owner, `SELECT count(*)::text AS n FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid() AND state <> 'idle'`);
    assert.equal(open.rows[0].n, "0");
  });
});
