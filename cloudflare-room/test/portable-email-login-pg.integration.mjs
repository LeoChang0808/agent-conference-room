// The synthetic Email login end to end on a real private PostgreSQL: the Email
// OTP core and the sign-in core, joined by the portable hand-off, with a fake
// delivery that only keeps codes in this test's memory.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createPgAccountEmailStore } from "../src/office-account-email-pg.mjs";
import { createAccountEmailLogin } from "../src/office-account-email.mjs";
import { createPgAccountSignInStore } from "../src/office-account-signin-pg.mjs";
import { createPortableEmailLogin } from "../src/portable-email-login.mjs";
import { NOW } from "./contracts/account-read-cases.mjs";
import { query } from "./support/account-read-pool.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";

const sha = value => createHash("sha256").update(value).digest("hex");
const A = "person@example.invalid", B = "second@example.invalid";
const POLICY = Object.freeze({ stock: 5, window: 5, windowMs: 3_600_000 });
const S = "account_synthetic.";
const wrong = code => String((Number(code) + 1) % 100_000_000).padStart(8, "0");

function steerable(pool) {
  const control = { lose: false };
  return Object.assign(control, { pool: { async connect() {
    const client = await pool.connect();
    return { on: (...a) => client.on(...a), off: (...a) => client.off(...a), release: d => client.release(d),
      async query(sql, values) {
        const result = await client.query(sql, values);
        if (sql === "COMMIT" && control.lose) throw new Error("Connection terminated unexpectedly");
        return result;
      } };
  } } });
}

test("synthetic Email login into sign-in on a real PostgreSQL", async t => {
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
  const owner = track(cluster.pool(4));
  for (const file of ["read", "signin", "email"]) {
    const schema = await readFile(new URL(`../schema/office-account-${file}-postgres.sql`, import.meta.url), "utf8");
    for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await query(owner, sql);
  }
  const mail = { sent: [], behaviour: null };
  const deliver = async message => {
    mail.sent.push(message);
    return mail.behaviour ? mail.behaviour(message) : true;
  };
  const signing = steerable(track(cluster.pool()));
  let clock = NOW;
  const now = () => clock;
  const emailPool = track(cluster.pool());
  // Built again for each case: both cores keep a clock that never goes back.
  let flow;
  const build = () => {
    const emailCore = createAccountEmailLogin({ store: createPgAccountEmailStore({ pool: emailPool }), deliver,
      key: "k".repeat(43), secret: "synthetic-test-only-email-bootstrap-secret", origin: "https://account-loopback.invalid",
      environment: "test", now, enabled: true });
    flow = createPortableEmailLogin({ login: emailCore, signInStore: createPgAccountSignInStore({ pool: signing.pool }),
      policy: POLICY, addresses: [A, B], environment: "test", now, enabled: true });
  };

  const fresh = async () => {
    signing.lose = false;
    clock = NOW;
    build();
    mail.sent.length = 0;
    mail.behaviour = null;
    await query(owner, `TRUNCATE ${["accounts", "account_identities", "account_creations", "account_sign_ins",
      "account_sessions", "account_memberships", "account_email_generations", "account_email_challenges",
      "account_email_limits"].map(n => S + n)}`);
  };
  const count = async table => Number((await query(owner, `SELECT count(*)::text AS n FROM ${S + table}`)).rows[0].n);
  const sessions = async () => (await query(owner, `SELECT token_hash, csrf_hash, revoked_at::text AS revoked
    FROM ${S}account_sessions ORDER BY expires_at, token_hash`)).rows;
  /** A browser: its signed value, echoed as cookie and header would be. */
  async function browser(priorToken = null) {
    const { browser: value } = await flow.bootstrap();
    return { browser: value, csrf: value, priorToken };
  }
  async function codeFor(who, email = A) {
    const before = mail.sent.length;
    assert.deepEqual(await flow.send({ ...who, email }), { status: "accepted" });
    assert.equal(mail.sent.length, before + 1, "no code was delivered");
    return mail.sent.at(-1).code;
  }

  await t.test("a fixed address signs in once; digests only, cookies after the commit, a pending account", async () => {
    await fresh();
    const who = await browser();
    const code = await codeFor(who);
    const result = await flow.finish({ ...who, email: A, code });
    assert.equal(result.status, "signed_in");
    const [stored] = await sessions();
    assert.deepEqual([stored.token_hash, stored.csrf_hash, stored.revoked], [sha(result.token), sha(result.csrf), null]);
    assert.deepEqual((await query(owner, `SELECT provider, issuer, subject FROM ${S}account_identities`)).rows,
      [{ provider: "email", issuer: "email", subject: A }]);
    const dump = JSON.stringify((await query(owner, `SELECT row_to_json(x) FROM (SELECT * FROM ${S}account_sessions) x`)).rows) +
      JSON.stringify((await query(owner, `SELECT row_to_json(x) FROM (SELECT * FROM ${S}account_email_challenges) x`)).rows) +
      JSON.stringify((await query(owner, `SELECT row_to_json(x) FROM (SELECT * FROM ${S}account_sign_ins) x`)).rows);
    for (const secret of [result.token, result.csrf, code, who.browser]) assert.ok(!dump.includes(secret));
    assert.equal(await count("account_memberships"), 0);
    // The same code again signs nobody in.
    assert.deepEqual(await flow.finish({ ...who, email: A, code }), { status: "failed" });
    assert.deepEqual([await count("account_sessions"), await count("account_sign_ins")], [1, 1]);
  });

  await t.test("another address, a missing echo, or another browser get the same answers and burn nothing", async () => {
    await fresh();
    const who = await browser();
    // Not a fixed address: no code, no row.
    assert.deepEqual(await flow.send({ ...who, email: "other@example.invalid" }), { status: "accepted" });
    assert.deepEqual([mail.sent.length, await count("account_email_challenges"), await count("account_email_limits")], [0, 0, 0]);
    const code = await codeFor(who);
    const limits = await count("account_email_limits");
    for (const request of [{ ...who, csrf: (await browser()).browser }, { ...who, csrf: undefined },
      { ...who, email: "other@example.invalid" }]) {
      assert.deepEqual(await flow.finish({ ...request, email: request.email ?? A, code }), { status: "failed" });
    }
    assert.equal(await count("account_email_limits"), limits, "refused before the Email core");
    const other = await browser();
    assert.deepEqual(await flow.finish({ ...other, email: A, code }), { status: "failed" });
    assert.equal(await count("account_sessions"), 0);
    assert.equal((await flow.finish({ ...who, email: A, code })).status, "signed_in");
  });

  await t.test("a wrong code fails and counts, three times at most; then the right one is closed too", async () => {
    await fresh();
    const who = await browser();
    const code = await codeFor(who);
    for (let i = 0; i < 3; i++) assert.deepEqual(await flow.finish({ ...who, email: A, code: wrong(code) }), { status: "failed" });
    assert.deepEqual(await flow.finish({ ...who, email: A, code }), { status: "failed" });
    assert.deepEqual([await count("account_sessions"), await count("accounts")], [0, 0]);
  });

  await t.test("the prior session the send carried must be the one the claim carries", async () => {
    await fresh();
    const first = await browser();
    const signedIn = await flow.finish({ ...first, email: A, code: await codeFor(first) });
    const prior = signedIn.token;
    const carrying = await browser(prior);
    const code = await codeFor(carrying);
    assert.deepEqual(await flow.finish({ ...carrying, priorToken: null, email: A, code }), { status: "failed" });
    const again = await browser(prior);
    const next = await flow.finish({ ...again, email: A, code: await codeFor(again) });
    assert.equal(next.status, "signed_in");
    const rows = await sessions();
    assert.equal(rows.find(row => row.token_hash === sha(prior)).revoked, String(NOW));
    assert.equal(await count("accounts"), 1, "the identity keeps its account");
  });

  await t.test("an expired code, or one that was never delivered, signs nobody in", async () => {
    await fresh();
    const who = await browser();
    const code = await codeFor(who);
    clock = NOW + 120_000;
    assert.deepEqual(await flow.finish({ ...who, email: A, code }), { status: "failed" });
    // One millisecond earlier it would have signed in.
    await fresh();
    const timely = await browser();
    const onTime = await codeFor(timely);
    clock = NOW + 119_999;
    assert.equal((await flow.finish({ ...timely, email: A, code: onTime })).status, "signed_in");
    await fresh();
    const late = await browser();
    mail.behaviour = () => false;
    const undelivered = await codeFor(late);
    assert.deepEqual(await flow.finish({ ...late, email: A, code: undelivered }), { status: "failed" });
    assert.equal(await count("account_sessions"), 0);
  });

  await t.test("an unknown sign-in commit throws, returns no cookie values, and the code is spent", async () => {
    await fresh();
    const who = await browser();
    const code = await codeFor(who);
    signing.lose = true;
    await assert.rejects(flow.finish({ ...who, email: A, code }), { code: "E_ACCOUNT_UNAVAILABLE" });
    signing.lose = false;
    // The commit did happen: the session exists, but nobody holds its token.
    assert.equal(await count("account_sessions"), 1);
    assert.deepEqual(await flow.finish({ ...who, email: A, code }), { status: "failed" });
  });

  await t.test("two fixed addresses are two identities; a code for one is not the other's", async () => {
    await fresh();
    const who = await browser();
    const code = await codeFor(who, A);
    assert.deepEqual(await flow.finish({ ...who, email: B, code }), { status: "failed" });
    const second = await browser();
    assert.equal((await flow.finish({ ...second, email: B, code: await codeFor(second, B) })).status, "signed_in");
    assert.equal((await flow.finish({ ...who, email: A, code })).status, "signed_in");
    const subjects = (await query(owner, `SELECT subject FROM ${S}account_identities ORDER BY subject`)).rows.map(r => r.subject);
    assert.deepEqual(subjects, [A, B]);
  });
});
