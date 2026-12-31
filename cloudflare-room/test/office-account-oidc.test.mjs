// Login state configuration, input rules and failure handling, without a database.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createPgAccountOidcStore } from "../src/office-account-oidc-pg.mjs";
import { createAccountGoogleLogin, isAuthorizationCode } from "../src/office-account-oidc.mjs";
import { NOW } from "./contracts/account-read-cases.mjs";
import { CALLBACK, LOGIN, sha, syntheticProvider } from "./support/account-oidc.mjs";

const reached = () => assert.fail("Reached the store");
const untouched = { open: reached, claim: reached, settle: reached, purge: reached };
const flow = (store = untouched, extra = {}) =>
  createAccountGoogleLogin({ store, provider: syntheticProvider(), ...LOGIN, ...extra });

test("off by default and only a synthetic, explicitly bounded configuration", async () => {
  for (const enabled of [undefined, false, "true", 1]) {
    const login = flow(untouched, { enabled });
    for (const run of [login.bootstrap, login.start, login.complete, login.purge]) {
      await assert.rejects(run(), { code: "E_ACCOUNT_DISABLED" });
    }
  }
  for (const change of [{ environment: "production" }, { origin: "https://example.com" }, { origin: "http://a.invalid" },
    { origin: "https://a.invalid/" }, { origin: "https://user@a.invalid" }, { origin: "https://a.invalid:444" },
    { secret: "short" }, { secret: undefined }, { clientId: "" }, { admissionLimit: undefined }, { admissionLimit: 0 },
    { admissionLimit: 1_000_000 }, { admissionLimit: "5" }, { timeoutMs: 0 }, { exchangeTimeoutMs: 10001 }, { provider: {} },
    { store: {} }]) {
    assert.throws(() => createAccountGoogleLogin({ store: untouched, provider: syntheticProvider(), ...LOGIN, ...change }),
      TypeError, JSON.stringify(change));
  }
});

test("unsigned browsers, other callbacks and malformed values reach no storage", async () => {
  const login = flow();
  const { browser } = await login.bootstrap();
  const forged = browser.slice(0, 42) + (browser[42] === "A" ? "E" : "A");
  const elsewhere = await flow(untouched, { origin: "https://other.invalid" }).bootstrap();
  for (const value of [undefined, "", forged, elsewhere.browser, "a".repeat(43)]) {
    assert.deepEqual(await login.start({ browser: value }), { status: "stale" });
  }
  for (const priorTokenHash of ["x", sha("p").toUpperCase(), 7]) {
    assert.deepEqual(await login.start({ browser, priorTokenHash }), { status: "stale" });
  }
  for (const at of [NOW + 300_000, NOW - 61_000]) {
    assert.deepEqual(await flow(untouched, { now: () => at }).start({ browser }), { status: "stale" });
  }
  const state = "s".repeat(43);
  const good = CALLBACK + "?state=" + state + "&code=c";
  for (const callback of [undefined, "", CALLBACK, CALLBACK + "/?state=" + state + "&code=c",
    good.replace("account-test", "other"), good.replace("https:", "http:"), good.replace("google", "link/google"),
    good + "&state=" + state, good + "&code=d", good + "&error=access_denied", good + "#x", good.replace("code=c", "code=%20"),
    good.replace(state, state.slice(1)), CALLBACK + "?code=c", CALLBACK + "?state=" + state,
    good + "&x=" + "y".repeat(4096), { toString: () => good }]) {
    assert.deepEqual(await login.complete({ browser, callback }), { status: "failed" }, String(callback));
  }
  for (const change of [{ browser: forged }, { browser: undefined }, { priorTokenHash: "x" }]) {
    assert.deepEqual(await login.complete({ browser, callback: good, ...change }), { status: "failed" });
  }
});

test("the code predicate is the one of the Google module", async () => {
  const source = await readFile(new URL("../src/account-google-oidc.mjs", import.meta.url), "utf8");
  const body = source.match(/function isGoogleAuthorizationCode\(code\) \{\s*return ([^;]+);/)[1];
  const original = new Function("code", "return " + body);
  for (const code of [undefined, 1, "", " ", "a", "a b", "x".repeat(4096), "x".repeat(4097), "\n"]) {
    assert.equal(isAuthorizationCode(code), original(code), JSON.stringify(code));
  }
});

function scripted({ commit = "COMMIT", failOn = null, standby = "false", rowCount = 1 } = {}) {
  const log = { statements: [], released: [], clients: [] };
  const pool = { async connect() {
    const client = Object.assign(new EventEmitter(), { release: destroy => log.released.push(destroy), async query(sql) {
      const verb = sql.trim().split(/\s+/)[0];
      log.statements.push(verb);
      if (verb === failOn) {
        const lost = () => new Error("Connection terminated unexpectedly " + sha("x"));
        client.emit("error", lost());
        throw lost();
      }
      if (verb === "INSERT") return { rowCount, rows: [] };
      if (verb === "COMMIT") return { command: commit, rows: [] };
      if (sql.includes("pg_is_in_recovery")) return { rows: [{ standby }] };
      return { rows: sql.includes("count(*)") ? [{ n: "0" }] : [] };
    } });
    log.clients.push(client);
    return client;
  } };
  const login = flow(createPgAccountOidcStore({ pool }));
  return { log, open: async () => login.start(await login.bootstrap()) };
}

test("an opening needs a real commit, and failures carry nothing and keep a listener", async () => {
  const good = scripted();
  assert.equal((await good.open()).status, "opened");
  assert.deepEqual([good.log.released, good.log.clients[0].listenerCount("error")], [[false], 0]);
  for (const change of [{ standby: "true" }, { rowCount: 0 }, { commit: "ROLLBACK" }, { failOn: "BEGIN" },
    { failOn: "INSERT" }, { failOn: "COMMIT" }]) {
    const bad = scripted(change);
    await assert.rejects(bad.open(), error => {
      assert.deepEqual([error.code, error.message, error.cause], ["E_ACCOUNT_UNAVAILABLE", "E_ACCOUNT_UNAVAILABLE", undefined]);
      return true;
    }, JSON.stringify(change));
    assert.deepEqual(bad.log.released, [true]);
    bad.log.clients[0].emit("error", new Error("Connection terminated"));
  }
});

test("a provider that cannot build the location opens nothing", async () => {
  const provider = { authorizationUrl() { throw new Error("secret"); }, exchangeAndVerify() {} };
  const login = flow(untouched, { provider });
  await assert.rejects(login.start(await login.bootstrap()), { code: "E_ACCOUNT_UNAVAILABLE" });
});

test("the browser value and a released row are judged again after the lock and the count", async () => {
  const LIFE = 300_000;
  // A store that runs decide the way the real one does, with waits the test controls.
  const fake = ({ row = null, beforeDecide = () => {}, duringCount = () => {} } = {}) => {
    const seen = { writes: [], counts: 0 };
    return Object.assign(seen, { open: async (request, decide) => {
      beforeDecide();
      const { value, write } = await decide(row, async () => { seen.counts++; duringCount(); return 0; });
      if (write) seen.writes.push(write);
      return value;
    }, claim: reached, settle: reached, purge: reached });
  };
  // Issued at NOW; the store's waits move the clock.
  const run = async ({ build }) => {
    let clock = NOW;
    const { browser } = await flow(untouched, { now: () => clock }).bootstrap();
    const store = fake(build(at => { clock = at; }));
    return { result: await flow(store, { now: () => clock }).start({ browser }), store };
  };
  // The lock was held until the browser value's exact expiry.
  const locked = await run({ build: set => ({ beforeDecide: () => set(NOW + LIFE) }) });
  assert.deepEqual([locked.result, locked.store.writes, locked.store.counts], [{ status: "stale" }, [], 0]);
  // The count was awaited across it.
  const counted = await run({ build: set => ({ beforeDecide: () => set(NOW + LIFE - 1), duringCount: () => set(NOW + LIFE) }) });
  assert.deepEqual([counted.result, counted.store.writes, counted.store.counts], [{ status: "stale" }, [], 1]);
  // A fresh browser value through the same waits opens, stamped after them.
  const fresh = await run({ build: set => ({ beforeDecide: () => set(NOW + LIFE - 2), duringCount: () => set(NOW + LIFE - 1) }) });
  assert.equal(fresh.result.status, "opened");
  assert.deepEqual([fresh.store.writes.length, fresh.store.writes[0].at, fresh.store.writes[0].expiresAt],
    [1, NOW + LIFE - 1, NOW + 2 * LIFE - 1]);
  // A released row that expires during the count, under a browser value issued ahead that outlives it.
  const released = { stateHash: null, expiresAt: NOW + LIFE, claimed: false, consumed: false };
  let clock = NOW + 50_000;
  const ahead = await flow(untouched, { now: () => clock }).bootstrap();
  clock = NOW + LIFE - 1;
  const lapse = fake({ row: released, duringCount: () => { clock = NOW + LIFE; } });
  assert.deepEqual(await flow(lapse, { now: () => clock }).start(ahead), { status: "stale" });
  assert.deepEqual([lapse.writes, lapse.counts], [[], 1]);
  clock = NOW + LIFE - 2;
  const live = fake({ row: released, duringCount: () => { clock = NOW + LIFE - 1; } });
  assert.equal((await flow(live, { now: () => clock }).start(ahead)).status, "opened");
  assert.equal(live.writes.length, 1);
});
