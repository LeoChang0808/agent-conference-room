// Email login configuration, input rules and failure handling, without a database.
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createPgAccountEmailStore } from "../src/office-account-email-pg.mjs";
import { createAccountEmailLogin } from "../src/office-account-email.mjs";
import { NOW } from "./contracts/account-read-cases.mjs";

const ORIGIN = "https://account-test.invalid";
const BASE = Object.freeze({ key: "k".repeat(43), secret: "synthetic-test-only-bootstrap-secret-value", origin: ORIGIN,
  environment: "test", now: () => NOW, enabled: true, deliver: async () => true });
const reached = () => assert.fail("Reached the store");
const untouched = { send: reached, settle: reached, claim: reached };
const service = (extra = {}) => createAccountEmailLogin({ store: untouched, ...BASE, ...extra });

test("off by default and only a synthetic, bounded configuration", async () => {
  for (const enabled of [undefined, false, "true", 1]) {
    const login = service({ enabled });
    for (const run of [login.bootstrap, login.send, login.claim]) await assert.rejects(run(), { code: "E_ACCOUNT_DISABLED" });
  }
  for (const change of [{ environment: "production" }, { origin: "https://example.com" }, { origin: "http://a.invalid" },
    { key: "short" }, { key: undefined }, { secret: "short" }, { secret: BASE.key }, { deliver: undefined }, { source: "" },
    { source: "x".repeat(101) }, { timeoutMs: 0 }, { deliveryTimeoutMs: 10001 }, { store: {} }]) {
    assert.throws(() => service(change), TypeError, JSON.stringify(change));
  }
});

test("unsigned browsers, other addresses and malformed codes reach no storage or delivery", async () => {
  const login = service({ deliver: reached });
  const { browser } = await login.bootstrap();
  const forged = browser.slice(0, 42) + (browser[42] === "A" ? "E" : "A");
  const email = "a@example.invalid";
  for (const change of [{ browser: forged }, { browser: undefined }, { email: "a@example.com" }, { email: "a" },
    { email: 7 }, { priorTokenHash: "x" }, { priorTokenHash: 7 }]) {
    assert.deepEqual(await login.send({ browser, email, ...change }), { status: "accepted" }, JSON.stringify(change));
    assert.deepEqual(await login.claim({ browser, email, code: "12345678", ...change }), { status: "failed" });
  }
  for (const code of [undefined, 12345678, "1234567", "123456789", "1234567a", " 12345678", "12345678\n"]) {
    assert.deepEqual(await login.claim({ browser, email, code }), { status: "failed" }, JSON.stringify(code));
  }
  for (const offset of [300_000, -61_000]) {
    assert.deepEqual(await service({ now: () => NOW + offset, deliver: reached }).send({ browser, email }),
      { status: "accepted" });
  }
  assert.deepEqual(await login.send(), { status: "accepted" });
  assert.deepEqual(await login.claim(), { status: "failed" });
});

function scripted({ commit = "COMMIT", failOn = null, standby = "false" } = {}) {
  const log = { released: [], clients: [], delivered: 0 };
  const pool = { async connect() {
    const client = Object.assign(new EventEmitter(), { release: destroy => log.released.push(destroy), async query(sql) {
      const verb = sql.trim().split(/\s+/)[0];
      if (verb === failOn) {
        const lost = () => new Error("Connection terminated unexpectedly password=synthetic");
        client.emit("error", lost());
        throw lost();
      }
      if (verb === "INSERT") return { rowCount: 1, rows: [] };
      if (verb === "COMMIT") return { command: commit, rows: [] };
      if (sql.includes("pg_is_in_recovery")) return { rows: [{ standby }] };
      return { rows: sql.includes("count(*)") ? [{ total: "0", source: "0", email: "0" }] : [] };
    } });
    log.clients.push(client);
    return client;
  } };
  const login = service({ store: createPgAccountEmailStore({ pool }), deliver: async () => { log.delivered++; return true; } });
  return { log, send: async () => login.send({ ...await login.bootstrap(), email: "a@example.invalid" }) };
}

test("nothing is delivered before a real commit, and failures carry nothing", async () => {
  const good = scripted();
  assert.deepEqual(await good.send(), { status: "accepted" });
  assert.deepEqual([good.log.delivered, good.log.released, good.log.clients[0].listenerCount("error")], [1, [false, false], 0]);
  for (const change of [{ standby: "true" }, { commit: "ROLLBACK" }, { failOn: "BEGIN" }, { failOn: "INSERT" },
    { failOn: "COMMIT" }]) {
    const bad = scripted(change);
    await assert.rejects(bad.send(), error => {
      assert.deepEqual([error.code, error.message, error.cause], ["E_ACCOUNT_UNAVAILABLE", "E_ACCOUNT_UNAVAILABLE", undefined]);
      return true;
    }, JSON.stringify(change));
    assert.deepEqual([bad.log.delivered, bad.log.released], [0, [true]]);
    bad.log.clients[0].emit("error", new Error("Connection terminated"));
  }
});

/** A store whose two waits, the gate and the count, each move the clock. */
function waiting(time, { browser, gate, count, commit, used = { all: 0, source: 0, email: 0 } }) {
  const log = { writes: [], delivered: 0, windows: [], settled: [] };
  const hash = createHash("sha256").update(browser).digest("hex");
  const challenge = { browserHash: hash, id: "c", expiresAt: 1_120_000, ready: true, attempts: 0, consumed: false,
    otpHash: createHmac("sha256", BASE.key).update(JSON.stringify(["test", "login", "a@example.invalid", "c", "12345678"]))
      .digest("hex") };
  const store = claiming => async (request, decide) => {
    time.at = gate ?? time.at;
    const out = await decide({
      existing: claiming ? challenge : null,
      generation: claiming ? { challengeId: "c", priorHash: null, expiresAt: 1_300_000, claimed: false } : null,
      used: async window => { log.windows.push(window); time.at = count ?? time.at; return used; },
    });
    if (out.write !== null) log.writes.push(out.write);
    time.at = commit ?? time.at;
    return out.value;
  };
  log.login = service({ now: () => time.at, store: { send: store(false), claim: store(true), settle: async (request, decide) => { log.settled.push(decide().delivered); } },
    deliver: async () => { log.delivered++; return true; } });
  return log;
}
async function issued(at) {
  return (await service({ now: () => at }).bootstrap()).browser;
}

test("a send that expires while waiting writes and delivers nothing", async () => {
  const browser = await issued(1_000_000);
  for (const [wait, expected] of [
    [{ gate: 1_300_000 }, []], [{ count: 1_300_000 }, []], [{ gate: 1_299_999, count: 1_300_000 }, []],
    // The window ends at 1200000: a count from before it admits nothing after it.
    [{ count: 1_200_000 }, []],
    [{ gate: 1_199_999 }, ["challenge"]], [{ gate: 1_200_000 }, ["challenge"]], [{ count: 1_299_999 }, []],
    [{ gate: 1_200_000, count: 1_299_999 }, ["challenge"]],
  ]) {
    const time = { at: 1_000_000 };
    const run = waiting(time, { browser, ...wait });
    assert.deepEqual(await run.login.send({ browser, email: "a@example.invalid" }), { status: "accepted" });
    assert.deepEqual([run.writes, run.delivered], [expected, expected.length], JSON.stringify(wait));
  }
});

test("a browser value that expires during the commit gets no code", async () => {
  const browser = await issued(1_000_000);
  for (const [commit, delivered] of [[1_299_999, 1], [1_300_000, 0]]) {
    const run = waiting({ at: 1_000_000 }, { browser, commit });
    await run.login.send({ browser, email: "a@example.invalid" });
    assert.deepEqual([run.delivered, run.settled], [delivered, [delivered === 1]], String(commit));
  }
});

test("a claim is judged at the time after the count", async () => {
  const browser = await issued(1_000_000);
  const claim = async wait => {
    const time = { at: 1_000_000 };
    const run = waiting(time, { browser, ...wait });
    const result = await run.login.claim({ browser, email: "a@example.invalid", code: "12345678" });
    return [result.status, run.writes];
  };
  assert.deepEqual(await claim({}), ["verified", ["claim"]]);
  assert.deepEqual(await claim({ count: 1_119_999 }), ["verified", ["claim"]]);
  // Expired: the attempt still spends the rate budget, and changes no row.
  for (const wait of [{ count: 1_120_000 }, { gate: 1_120_000 }]) {
    assert.deepEqual(await claim(wait), ["failed", ["budget"]], JSON.stringify(wait));
  }
  // Across a window the old count admits nothing, whichever way it came out.
  for (const used of [undefined, { all: 100, source: 30, email: 8 }]) {
    const time = { at: 1_199_000 };
    const run = waiting(time, { browser, count: 1_200_000, used });
    assert.deepEqual(await run.login.claim({ browser, email: "a@example.invalid", code: "12345678" }), { status: "failed" });
    assert.deepEqual([run.writes, run.windows], [[], [3]]);
  }
});
