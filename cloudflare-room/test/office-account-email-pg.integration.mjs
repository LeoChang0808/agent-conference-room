// Email OTP login on a real private PostgreSQL: bindings, limits, races,
// restart, and the same script against the D1 statements.
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createEmailOtp } from "../src/account-email-otp.mjs";
import { ensureLoginGeneration } from "../src/account-login-admission.mjs";
import { createPgAccountEmailStore } from "../src/office-account-email-pg.mjs";
import { createAccountEmailLogin } from "../src/office-account-email.mjs";
import { createPgAccountSignInStore } from "../src/office-account-signin-pg.mjs";
import { createAccountSignIn } from "../src/office-account-signin.mjs";
import { NOW } from "./contracts/account-read-cases.mjs";
import { checkout, query, readOnlyRole } from "./support/account-read-pool.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";

const unavailable = { code: "E_ACCOUNT_UNAVAILABLE" };
const ORIGIN = "https://account-test.invalid";
const KEY = "k".repeat(43);
const T = name => "account_synthetic.account_email_" + name;
const sha = value => createHash("sha256").update(value).digest("hex");
const wrong = code => String((Number(code) + 1) % 100_000_000).padStart(8, "0");
const A = "a@example.invalid";

async function until(condition) {
  for (let i = 0; i < 500 && !condition(); i++) await delay(10);
  assert.ok(condition(), "Condition was not reached");
}
/** A pool whose COMMIT can be held or lost. */
function steerable(pool) {
  const control = { hold: null, held: false, lose: null };
  return Object.assign(control, { pool: { async connect() {
    const client = await pool.connect();
    return { on: (...a) => client.on(...a), off: (...a) => client.off(...a), release: d => client.release(d),
      async query(sql, values) {
        if (sql !== "COMMIT") return client.query(sql, values);
        if (control.hold) { control.held = true; await control.hold; }
        if (control.lose === "before") throw new Error("Connection terminated unexpectedly");
        const result = await client.query(sql, values);
        if (control.lose === "after") throw new Error("Connection terminated unexpectedly");
        return result;
      } };
  } } });
}

test("account Email login on a real PostgreSQL", async t => {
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
  for (const file of ["read", "signin", "email"]) {
    const schema = await readFile(new URL(`../schema/office-account-${file}-postgres.sql`, import.meta.url), "utf8");
    for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) await query(owner, sql);
  }
  // The login role sees its three tables and nothing of accounts or sessions.
  await query(owner, "CREATE ROLE account_email NOLOGIN");
  await query(owner, "GRANT USAGE ON SCHEMA account_synthetic TO account_email");
  await query(owner, `GRANT SELECT, INSERT, UPDATE, DELETE ON ${T("generations")}, ${T("challenges")} TO account_email`);
  await query(owner, `GRANT SELECT, INSERT, DELETE ON ${T("limits")} TO account_email`);

  let raw, stores;
  const connect = () => {
    raw = [track(cluster.pool()), track(cluster.pool())];
    stores = raw.map(pool => steerable(readOnlyRole(pool, "account_email")));
  };
  connect();
  const mail = { sent: [], behaviour: null };
  const deliver = async message => {
    mail.sent.push(message);
    return mail.behaviour ? mail.behaviour(message) : true;
  };
  const service = (via = 0, extra = {}) => createAccountEmailLogin({ store: createPgAccountEmailStore({ pool: stores[via].pool }),
    deliver, key: KEY, secret: "synthetic-test-only-bootstrap-secret-value", origin: ORIGIN, environment: "test",
    now: () => NOW, enabled: true, ...extra });
  const later = offset => ({ now: () => NOW + offset });
  const count = async (name, where = "true") => Number((await query(owner,
    `SELECT count(*)::text AS n FROM ${T(name)} WHERE ${where}`)).rows[0].n);
  const challenge = async (email = A) => (await query(owner, `SELECT browser_hash, challenge_id, otp_hash,
    expires_at::text AS expires, ready::text AS ready, attempts::text AS attempts, consumed::text AS consumed
    FROM ${T("challenges")} WHERE email = $1`, [email])).rows[0] ?? null;
  async function fresh() {
    for (const store of stores) Object.assign(store, { hold: null, held: false, lose: null });
    mail.sent.length = 0;
    mail.behaviour = null;
    await query(owner, `TRUNCATE ${T("generations")}, ${T("challenges")}, ${T("limits")}`);
  }
  const holding = control => {
    let release;
    control.hold = new Promise(resolve => { release = resolve; });
    return () => { control.hold = null; control.held = false; release(); };
  };
  const browser = async (issued = 0) => (await service(0, later(issued)).bootstrap()).browser;
  /** Send and return what a claim needs. */
  async function sent(email = A, extra = {}, via = 0, options = {}) {
    const login = { browser: await browser(), email, ...extra };
    const before = mail.sent.length;
    assert.deepEqual(await service(via, options).send(login), { status: "accepted" });
    assert.equal(mail.sent.length, before + 1, "no code was sent");
    return { ...login, code: mail.sent.at(-1).code };
  }
  const claim = async (login, via = 0, options = {}) => (await service(via, options).claim(login)).status;

  await t.test("a code is sent, stored only as a keyed digest and claimed once", async () => {
    await fresh();
    const login = await sent("A@EXAMPLE.INVALID", { priorTokenHash: sha("prior") });
    assert.deepEqual(mail.sent[0], { environment: "test", purpose: "login", email: "A@example.invalid", code: login.code });
    assert.match(login.code, /^[0-9]{8}$/);
    const row = await challenge("A@example.invalid");
    assert.deepEqual([row.ready, row.attempts, row.consumed, row.expires], ["true", "0", "false", String(NOW + 120_000)]);
    const everything = JSON.stringify([(await query(owner, `SELECT * FROM ${T("challenges")}`)).rows,
      (await query(owner, `SELECT * FROM ${T("generations")}`)).rows, (await query(owner, `SELECT * FROM ${T("limits")}`)).rows]);
    for (const secret of [login.code, login.browser, KEY, sha(login.code)]) assert.ok(!everything.includes(secret));
    assert.equal(row.otp_hash, createHmac("sha256", KEY)
      .update(JSON.stringify(["test", "login", "A@example.invalid", row.challenge_id, login.code])).digest("hex"));
    const result = await service(1).claim(login);
    assert.deepEqual(result, { status: "verified", provider: "email", issuer: "email", subject: "A@example.invalid",
      proofHash: sha("email-login:" + row.challenge_id), expiresAt: NOW + 300_000, priorTokenHash: sha("prior") });
    for (const via of [0, 1]) assert.equal(await claim(login, via), "failed");
    // The browser generation is spent: no further code for it.
    await service().send(login);
    assert.equal(mail.sent.length, 1);
  });

  await t.test("another browser, prior, address or code makes no proof", async () => {
    await fresh();
    const login = await sent(A, { priorTokenHash: sha("prior") });
    const other = await sent("b@example.invalid");
    for (const change of [{ browser: other.browser }, { browser: await browser() }, { priorTokenHash: null },
      { priorTokenHash: sha("else") }, { email: "b@example.invalid" }, { email: "c@example.invalid" }]) {
      assert.equal(await claim({ ...login, ...change }), "failed", JSON.stringify(change));
    }
    // Cross-bound attempts spend no attempt of this challenge.
    assert.equal((await challenge()).attempts, "0");
    assert.equal(await claim({ ...login, code: wrong(login.code) }), "failed");
    assert.equal((await challenge()).attempts, "1");
    assert.equal(await claim(login), "verified");
  });

  await t.test("each binding holds on its own, whatever the other row says", async () => {
    // Rows no normal flow produces; a later change must not make one of them a way in.
    for (const tamper of [`UPDATE ${T("challenges")} SET browser_hash = '${sha("other")}'`,
      `UPDATE ${T("generations")} SET challenge_id = 'other'`, `UPDATE ${T("generations")} SET claimed = true`,
      `UPDATE ${T("challenges")} SET consumed = true`]) {
      await fresh();
      const login = await sent();
      await query(owner, tamper);
      assert.equal(await claim(login), "failed", tamper);
    }
  });

  await t.test("an expired generation sends nothing to a browser value that outlives it", async () => {
    await fresh();
    // Issued by an instance whose clock runs ahead, within the tolerated skew.
    const login = { browser: await browser(50_000), email: A };
    await service().send(login);
    await service(0, later(300_000)).send(login);
    assert.equal(mail.sent.length, 1);
  });

  await t.test("a challenge allows three attempts", async () => {
    await fresh();
    const login = await sent();
    for (let i = 0; i < 3; i++) assert.equal(await claim({ ...login, code: wrong(login.code) }, i % 2), "failed");
    assert.equal(await claim(login), "failed");
    assert.deepEqual([(await challenge()).attempts, (await challenge()).consumed], ["3", "false"]);
    await fresh();
    const third = await sent();
    for (let i = 0; i < 2; i++) await claim({ ...third, code: wrong(third.code) });
    assert.equal(await claim(third), "verified");
  });

  await t.test("codes and generations expire to the millisecond", async () => {
    await fresh();
    let login = await sent();
    assert.equal(await claim(login, 0, later(120_000)), "failed");
    assert.equal(await claim(login, 0, later(119_999)), "verified");
    await fresh();
    login = await sent();
    // A later send in the same generation replaces the code; the old one is dead.
    await service(0, later(200_000)).send(login);
    const renewed = { ...login, code: mail.sent.at(-1).code };
    assert.notEqual(renewed.code, login.code);
    assert.equal(await claim(login, 0, later(200_001)), "failed");
    assert.equal(await claim(renewed, 0, later(300_000)), "failed", "outlived its generation");
    assert.equal(await claim(renewed, 0, later(299_999)), "verified");
  });

  /** Run while another connection holds the gate; the clock moves before it is given up. */
  async function behindGate(start, at) {
    const time = { at: NOW };
    const { client, done } = await checkout(owner);
    let running;
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('account_synthetic.email_otp'), hashtext('test'))");
      running = start(() => time.at);
      let waiters = 0;
      for (let i = 0; i < 100 && waiters === 0; i++) {
        await delay(10);
        waiters = Number((await query(owner,
          "SELECT count(*)::text AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted")).rows[0].n);
      }
      assert.equal(waiters, 1, "did not wait for the gate");
      time.at = at;
      await client.query("COMMIT");
    } finally {
      done(false);
    }
    return running;
  }

  await t.test("a browser value that expires behind the gate sends nothing", async () => {
    for (const [at, sends] of [[NOW + 300_000, 0], [NOW + 299_999, 1]]) {
      await fresh();
      const login = { browser: await browser(), email: A };
      await behindGate(now => service(0, { now }).send(login), at);
      assert.deepEqual([mail.sent.length, await count("challenges"), await count("generations"), await count("limits")],
        [sends, sends, sends, sends], String(at - NOW));
    }
  });

  await t.test("a code that expires behind the gate is not claimed", async () => {
    for (const [at, status] of [[NOW + 120_000, "failed"], [NOW + 119_999, "verified"]]) {
      await fresh();
      const login = await sent();
      const result = await behindGate(now => service(1, { now }).claim(login), at);
      const used = status === "verified" ? ["1", "true"] : ["0", "false"];
      assert.equal(result.status, status);
      assert.deepEqual([(await challenge()).attempts, (await challenge()).consumed,
        await count("generations", "claimed"), await count("limits", "action = 'verify'")],
      [...used, status === "verified" ? 1 : 0, 1]);
    }
  });

  await t.test("a slow count is followed by a fresh look at the clock", async () => {
    /** The real store, with the clock moving while the count is read. */
    const slow = (time, at) => {
      const inner = createPgAccountEmailStore({ pool: stores[0].pool });
      const late = name => (request, decide) => inner[name](request, seen => decide({ ...seen,
        used: async window => { const used = await seen.used(window); time.at = at; return used; } }));
      return service(0, { now: () => time.at, store: { send: late("send"), claim: late("claim"), settle: inner.settle } });
    };
    for (const [at, status, spent] of [[120_000, "failed", 1], [119_999, "verified", 1], [300_000, "failed", 0]]) {
      await fresh();
      const login = await sent();
      assert.equal((await slow({ at: NOW }, NOW + at).claim(login)).status, status, String(at));
      assert.equal(await count("limits", "action = 'verify'"), spent, String(at));
    }
    for (const [at, sends] of [[300_000, 0], [299_999, 1]]) {
      await fresh();
      await slow({ at: NOW }, NOW + at).send({ browser: await browser(), email: A });
      assert.deepEqual([mail.sent.length, await count("challenges"), await count("limits")], [sends, sends, sends],
        String(at));
    }
  });

  await t.test("a released generation keeps its deadline, within that of its browser value", async () => {
    await fresh();
    const login = { browser: (await service(0, later(-100_000)).bootstrap()).browser, email: A };
    const generation = async () => (await query(owner,
      `SELECT expires_at::text AS expires, challenge_id FROM ${T("generations")}`)).rows[0];
    mail.behaviour = async () => false;
    await service().send(login);
    assert.deepEqual(await generation(), { expires: String(NOW + 200_000), challenge_id: null });
    mail.behaviour = null;
    await service(0, later(150_000)).send(login);
    assert.equal((await generation()).expires, String(NOW + 200_000));
    const renewed = { ...login, code: mail.sent.at(-1).code };
    assert.equal(await claim(renewed, 0, later(200_000)), "failed");
    await service(0, later(200_000)).send(login);
    assert.equal(mail.sent.length, 2);
  });

  await t.test("another browser takes an address over; one browser holds one address", async () => {
    await fresh();
    const first = await sent();
    const second = await sent();
    assert.equal(await claim(first), "failed");
    // The first browser was released and may ask again.
    await service().send(first);
    assert.equal(mail.sent.length, 3);
    assert.equal(await claim(second), "failed");
    assert.equal(await claim({ ...first, code: mail.sent.at(-1).code }), "verified");
    await fresh();
    const login = await sent();
    await service().send({ ...login, email: "b@example.invalid" });
    assert.equal(mail.sent.length, 1);
    assert.equal(await challenge("b@example.invalid"), null);
  });

  await t.test("an undelivered code is withdrawn and the browser released", async () => {
    for (const behaviour of [async () => false, async () => "true", async () => { throw new Error("smtp"); },
      () => new Promise(() => {})]) {
      await fresh();
      mail.behaviour = behaviour;
      const login = { browser: await browser(), email: A };
      assert.deepEqual(await service(0, { deliveryTimeoutMs: 50 }).send(login), { status: "accepted" }, String(behaviour));
      assert.equal(await challenge(), null);
      assert.equal(await count("generations", "challenge_id IS NOT NULL"), 0);
      assert.equal(await claim({ ...login, code: mail.sent[0].code }), "failed");
      mail.behaviour = null;
      await service().send(login);
      assert.equal(await claim({ ...login, code: mail.sent.at(-1).code }), "verified");
    }
  });

  await t.test("a code is not usable before delivery is confirmed", async () => {
    await fresh();
    let during;
    const login = { browser: await browser(), email: A };
    mail.behaviour = async message => { during = await claim({ ...login, code: message.code }, 1); return true; };
    await service().send(login);
    assert.equal(during, "failed");
    assert.deepEqual([(await challenge()).attempts, (await challenge()).ready], ["0", "true"]);
  });

  await t.test("send limits hold per address, per source and in all, then reset", async () => {
    await fresh();
    for (let i = 0; i < 5; i++) await service(i % 2).send({ browser: await browser(), email: A });
    assert.equal(mail.sent.length, 3);
    for (let i = 0; i < 12; i++) await service().send({ browser: await browser(), email: `s${i}@example.invalid` });
    assert.equal(mail.sent.length, 12);
    for (const source of ["two", "three"]) {
      for (let i = 0; i < 12; i++) {
        await service(0, { source }).send({ browser: await browser(), email: `${source}${i}@example.invalid` });
      }
    }
    assert.deepEqual([mail.sent.length, await count("limits")], [30, 30]);
    const next = 300_000;
    await service(0, later(next)).send({ browser: await browser(next), email: A });
    assert.deepEqual([mail.sent.length, await count("limits")], [31, 1]);
  });

  await t.test("verify limits hold per address, per source and in all", async () => {
    await fresh();
    const login = await sent();
    const guess = (email, extra) => claim({ ...login, email, code: "00000000" }, 0, extra);
    for (let i = 0; i < 8; i++) assert.equal(await guess("z@example.invalid"), "failed");
    for (let i = 0; i < 3; i++) await guess("z@example.invalid");
    assert.equal(await count("limits", "action = 'verify'"), 8);
    for (let i = 0; i < 25; i++) await guess(`v${i}@example.invalid`);
    assert.equal(await count("limits", "action = 'verify'"), 30);
    assert.equal(await claim(login), "failed", "the source is exhausted");
    for (const source of ["two", "three", "four"]) {
      for (let i = 0; i < 30; i++) await guess(`${source}${i}@example.invalid`, { source });
    }
    assert.equal(await count("limits", "action = 'verify'"), 100);
    assert.equal(await claim(login, 0, { source: "five" }), "failed");
    assert.equal((await challenge()).attempts, "0");
  });

  await t.test("concurrent claims from two pools verify once, and sends respect the cap", async () => {
    await fresh();
    const login = await sent();
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => claim(login, i % 2)));
    assert.equal(results.filter(status => status === "verified").length, 1, results.join());
    await fresh();
    const browsers = await Promise.all(Array.from({ length: 6 }, () => browser()));
    await Promise.all(browsers.map((value, i) => service(i % 2).send({ browser: value, email: A })));
    assert.deepEqual([mail.sent.length, await count("challenges"), await count("limits")], [3, 1, 3]);
  });

  await t.test("a second claim waits for the first", async () => {
    await fresh();
    const login = await sent();
    const release = holding(stores[0]);
    const first = claim(login);
    await until(() => stores[0].held);
    let done = false;
    const second = claim(login, 1).finally(() => { done = true; });
    await delay(150);
    assert.equal(done, false, "did not wait for the gate");
    release();
    assert.deepEqual([await first, await second], ["verified", "failed"]);
  });

  await t.test("expired rows are pruned by the next accepted send", async () => {
    await fresh();
    await sent("old@example.invalid");
    await service(0, later(300_000)).send({ browser: await browser(300_000), email: "new@example.invalid" });
    assert.deepEqual([await count("challenges"), await count("generations")], [1, 1]);
  });

  await t.test("an unknown commit never yields a code or proof that was not committed", async () => {
    for (const lose of ["before", "after"]) {
      await fresh();
      const login = { browser: await browser(), email: A };
      stores[0].lose = lose;
      await assert.rejects(service().send(login), unavailable);
      assert.equal(mail.sent.length, 0);
      stores[0].lose = null;
      // A repeat replaces the challenge nobody received; a committed one stays counted.
      await service().send(login);
      assert.deepEqual([mail.sent.length, await count("limits")], [1, lose === "before" ? 1 : 2], lose);
      assert.equal(await claim({ ...login, code: mail.sent[0].code }), "verified");

      await fresh();
      const other = await sent();
      stores[0].lose = lose;
      await assert.rejects(service().claim(other), unavailable);
      stores[0].lose = null;
      assert.equal(await claim(other), lose === "before" ? "verified" : "failed", lose);
    }
  });

  await t.test("a held gate is unavailable and writes nothing", async () => {
    await fresh();
    const login = await sent();
    const before = await challenge();
    const { client, done } = await checkout(owner);
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('account_synthetic.email_otp'), hashtext('test'))");
      for (const timeoutMs of [5000, 200]) await assert.rejects(service(0, { timeoutMs }).claim(login), unavailable);
    } finally {
      done(true);
    }
    await delay(300);
    assert.deepEqual([await challenge(), await count("limits")], [before, 1]);
  });

  await t.test("challenges, attempts and limits survive a restart", async () => {
    await fresh();
    const login = await sent();
    await claim({ ...login, code: wrong(login.code) });
    const spent = await sent("b@example.invalid");
    await claim(spent);
    await Promise.all([...pools].map(pool => pool.end()));
    pools.clear();
    cluster.restart();
    owner = track(cluster.pool(4));
    connect();
    assert.equal((await challenge()).attempts, "1");
    assert.equal(await claim(spent), "failed");
    assert.equal(await claim(login, 1), "verified");
    assert.equal(await count("limits"), 6);
  });

  /** The unchanged D1 module over real SQLite, and this store. Not D1. */
  await t.test("sends and claims decide like the D1 module", async context => {
    await fresh();
    const sqlite = new DatabaseSync(":memory:");
    for (const file of ["0002_google_login.sql", "0003_email_login.sql", "0007_login_admission.sql"]) {
      sqlite.exec(await readFile(new URL("../migrations/account/" + file, import.meta.url), "utf8"));
    }
    const prepare = (sql, args = []) => ({ sql, args, bind: (...next) => prepare(sql, next),
      run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }),
      first: async () => sqlite.prepare(sql).get(...args) ?? null });
    const db = { prepare, batch: async list => list.map(({ sql, args }) => sql.includes("RETURNING")
      ? { results: sqlite.prepare(sql).all(...args) }
      : { meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }) };
    let clock = NOW;
    context.mock.method(Date, "now", () => clock);
    const d1Codes = {}, pgCodes = {};
    let delivers = true;
    const d1 = createEmailOtp({ environment: "test", secret: KEY,
      deliver: async ({ email, code }) => { d1Codes[email] = code; d1Codes.count++; return delivers; } });
    const browsers = {};
    for (const name of ["x", "y", "z"]) browsers[name] = await browser();
    const B = "b@example.invalid";
    const script = [["send", "x", A], ["claim", "x", A, "wrong"], ["claim", "y", A], ["claim", "x", A, "right", "p"],
      ["send", "x", B], ["send", "y", A], ["claim", "x", A], ["send", "x", B], ["claim", "x", B], ["claim", "x", B],
      ["send", "x", B], ["send", "y", A, "fail"], ["send", "z", A], ["send", "z", A], ["claim", "z", A, "wrong"],
      ["claim", "z", A, "wrong"], ["claim", "z", A, "wrong"], ["claim", "z", A], ["claim", "y", A, "wrong"],
      ["claim", "y", A], ["claim", "y", A], ["claim", "y", A], ["claim", "y", A], ["send", "y", B]];
    let step = 0, verified = 0;
    for (const [action, name, email, mode, priorName] of script) {
      const at = NOW + 1000 * ++step;
      clock = at;
      const value = browsers[name], priorTokenHash = priorName ? sha(priorName) : null;
      delivers = mode !== "fail";
      mail.behaviour = async () => delivers;
      if (action === "send") {
        const d1Before = d1Codes.count ??= 0, pgBefore = mail.sent.length;
        await ensureLoginGeneration(db, { environment: "test", browser: sha(value), at, limit: 1000 });
        await d1.send(db, sha(value), priorTokenHash, email);
        await service(0, { now: () => at }).send({ browser: value, email, priorTokenHash });
        assert.equal(mail.sent.length - pgBefore, d1Codes.count - d1Before, `step ${step}: codes sent`);
        if (mail.sent.length > pgBefore) pgCodes[email] = mail.sent.at(-1).code;
      } else {
        const code = codes => mode === "wrong" || !codes[email] ? wrong(codes[email] ?? "0") : codes[email];
        const expected = await d1.claim(db, sha(value), priorTokenHash, email, code(d1Codes));
        const actual = await service(0, { now: () => at })
          .claim({ browser: value, email, priorTokenHash, code: code(pgCodes) });
        assert.equal(actual.status === "verified", expected !== null, `step ${step}`);
        verified += expected ? 1 : 0;
      }
      const d1State = sqlite.prepare(`SELECT email, attempts, consumed, ready FROM account_email_challenges ORDER BY email`)
        .all().map(row => [row.email, row.attempts, row.consumed, row.ready]);
      const pgState = (await query(owner, `SELECT email, attempts::text AS attempts, consumed::int::text AS consumed,
        ready::int::text AS ready FROM ${T("challenges")} ORDER BY email`)).rows
        .map(row => [row.email, Number(row.attempts), Number(row.consumed), Number(row.ready)]);
      assert.deepEqual(pgState, d1State, `step ${step}`);
      assert.equal(await count("limits"), sqlite.prepare("SELECT COUNT(*) AS n FROM account_email_limits").get().n,
        `step ${step}: budget`);
    }
    assert.ok(verified >= 1);
  });

  await t.test("the verified result is what the sign-in core accepts", async () => {
    await fresh();
    await query(owner, "TRUNCATE account_synthetic.accounts CASCADE");
    const login = await sent(A);
    let proof = null;
    const signIn = createAccountSignIn({ environment: "test", now: () => NOW, enabled: true,
      policy: { stock: 1, window: 1, windowMs: 1000 }, store: createPgAccountSignInStore({ pool: owner }),
      verifier: { verify: async input => {
        proof ??= await service().claim(input);
        return proof.status === "verified" ? proof : null;
      } } });
    const request = { proof: login, tokenHash: sha("token"), csrfHash: sha("csrf") };
    assert.deepEqual(await signIn.signIn(request), { status: "signed_in" });
    assert.deepEqual(await signIn.signIn(request), { status: "signed_in" });
    const identity = await query(owner, "SELECT provider, subject FROM account_synthetic.account_identities");
    assert.deepEqual(identity.rows, [{ provider: "email", subject: A }]);
  });

  await t.test("the login role cannot reach accounts or sessions, and nothing is left open", async () => {
    for (const sql of ["SELECT 1 FROM account_synthetic.accounts", "SELECT 1 FROM account_synthetic.account_sessions",
      `UPDATE ${T("limits")} SET window_id = 0`, `TRUNCATE ${T("challenges")}`]) {
      await assert.rejects(query(readOnlyRole(raw[0], "account_email"), sql), { code: "42501" }, sql);
    }
    const open = await query(owner, `SELECT count(*)::text AS n FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid() AND state <> 'idle'`);
    assert.equal(open.rows[0].n, "0");
  });
});
