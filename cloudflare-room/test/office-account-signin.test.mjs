// Sign-in input rules and failure handling, with a stub store and a scripted pool.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { IDLE_MS } from "../src/account-workspace-read.mjs";
import { pendingPolicy } from "../src/account-session-write.mjs";
import { createPgAccountSignInStore } from "../src/office-account-signin-pg.mjs";
import { SESSION_MS, createAccountSignIn } from "../src/office-account-signin.mjs";
import { NOW } from "./contracts/account-read-cases.mjs";
import { POLICY, digests, sha, syntheticVerifier } from "./support/account-signin.mjs";

const service = (store, verifier, extra = {}) => createAccountSignIn({ store, verifier, environment: "test",
  now: () => NOW, enabled: true, policy: POLICY, ...extra });
const untouched = { signIn: () => assert.fail("Reached the store") };

test("off by default, synthetic scope only and an explicit policy", async () => {
  const verifier = { verify: () => assert.fail("Verified while disabled") };
  for (const enabled of [undefined, false, "true", 1]) {
    await assert.rejects(createAccountSignIn({ store: untouched, verifier, environment: "test", now: () => NOW, enabled })
      .signIn({ proof: "p", ...digests("a") }), { code: "E_ACCOUNT_DISABLED" });
  }
  for (const change of [{ environment: "production" }, { policy: {} }, { policy: { ...POLICY, stock: 0 } },
    { policy: { ...POLICY, window: "4" } }, { policy: { ...POLICY, windowMs: 1.5 } }, { timeoutMs: 0 }]) {
    assert.throws(() => service(untouched, verifier, change), TypeError);
  }
});

test("every policy the D1 module produces is accepted unchanged, and nothing beyond it", () => {
  const env = seconds => ({ ACCOUNT_PENDING_STOCK_LIMIT: "9999999", ACCOUNT_PENDING_WINDOW_LIMIT: "9999999",
    ACCOUNT_PENDING_WINDOW_SECONDS: seconds });
  assert.equal(pendingPolicy({}, true).windowMs, 86_400_000);
  assert.equal(pendingPolicy(env("9999999"), false).windowMs, 9_999_999_000);
  for (const policy of [pendingPolicy({}, true), pendingPolicy(env("1"), false), pendingPolicy(env("86400"), false),
    pendingPolicy(env("9999999"), false)]) {
    service(untouched, syntheticVerifier(), { policy });
  }
  for (const change of [{ windowMs: 9_999_999_001 }, { windowMs: 0 }, { windowMs: -1000 }, { windowMs: 1000.5 },
    { windowMs: "86400000" }, { windowMs: Infinity }, { windowMs: NaN }, { windowMs: 2 ** 53 }, { windowMs: undefined },
    { stock: 10_000_000 }, { window: 10_000_000 }, { stock: 86_400_000 }]) {
    assert.throws(() => service(untouched, syntheticVerifier(), { policy: { ...POLICY, ...change } }), TypeError,
      JSON.stringify(change));
  }
});

test("only canonical digests and a canonical verified identity reach the store", async () => {
  const verifier = syntheticVerifier();
  const signIn = service(untouched, verifier).signIn;
  const proof = verifier.issue("subject-1");
  const good = digests("a");
  for (const change of [{ tokenHash: good.tokenHash.toUpperCase() }, { tokenHash: good.tokenHash + "\n" },
    { csrfHash: "" }, { csrfHash: undefined }, { csrfHash: good.tokenHash }, { tokenHash: { toString: () => good.tokenHash } }]) {
    assert.deepEqual(await signIn({ proof, ...good, ...change }), { status: "unauthenticated" });
  }
  // What the client claims about itself is not an identity.
  assert.deepEqual(await signIn({ ...good, provider: "google", issuer: "https://accounts.google.com",
    subject: "subject-1", accountId: "viewer", email: "a@example.invalid", proof: "unknown" }), { status: "unauthenticated" });
  assert.deepEqual(await signIn(), { status: "unauthenticated" });
  for (const bad of [{ provider: "github" }, { provider: "__proto__" }, { issuer: "accounts.google.com" },
    { issuer: "email" }, { subject: "" }, { subject: "a b" }, { subject: "x".repeat(256) }, { subject: 7 },
    { proofHash: sha("p").toUpperCase() }, { proofHash: undefined }, { expiresAt: "later" },
    { priorTokenHash: "short" }, { priorTokenHash: good.tokenHash }]) {
    const handle = verifier.issue("subject-1", bad);
    assert.deepEqual(await signIn({ proof: handle, ...good }), { status: "unauthenticated" }, JSON.stringify(bad));
  }
  for (const subject of ["a@EXAMPLE.INVALID", "a@example.com", " a@example.invalid", "not-an-address"]) {
    const handle = verifier.issue(subject, { provider: "email" });
    assert.deepEqual(await signIn({ proof: handle, ...good }), { status: "unauthenticated" }, subject);
  }
});

test("a failing or slow verifier is unavailable and reveals nothing", async () => {
  for (const verify of [() => Promise.reject(new Error("secret=" + sha("x"))), () => new Promise(() => {})]) {
    await assert.rejects(service(untouched, { verify }, { timeoutMs: 40 }).signIn({ proof: "p", ...digests("a") }), error => {
      assert.deepEqual([error.code, error.message, error.cause], ["E_ACCOUNT_UNAVAILABLE", "E_ACCOUNT_UNAVAILABLE", undefined]);
      return true;
    });
  }
  let release, calls = 0;
  const late = { verify: () => new Promise(resolve => { release = resolve; }) };
  const verifier = syntheticVerifier();
  const proof = verifier.issue("late");
  await assert.rejects(service({ signIn: () => { calls++; } }, late, { timeoutMs: 20 }).signIn({ proof, ...digests("a") }));
  release(await verifier.verify(proof));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(calls, 0, "a request given up started the write");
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
  const verifier = syntheticVerifier();
  const run = () => service(createPgAccountSignInStore({ pool }), verifier)
    .signIn({ proof: verifier.issue("subject-1"), ...digests("a") });
  return { log, run };
}

test("success needs a real commit, and failures carry nothing and keep a listener", async () => {
  const good = scripted();
  assert.deepEqual(await good.run(), { status: "signed_in" });
  assert.deepEqual(good.log.statements.slice(-6), ["INSERT", "INSERT", "INSERT", "INSERT", "INSERT", "COMMIT"]);
  assert.deepEqual([good.log.released, good.log.clients[0].listenerCount("error")], [[false], 0]);
  for (const change of [{ standby: "true" }, { rowCount: 0 }, { commit: "ROLLBACK" }, { failOn: "BEGIN" },
    { failOn: "INSERT" }, { failOn: "COMMIT" }]) {
    const bad = scripted(change);
    await assert.rejects(bad.run(), error => {
      assert.deepEqual([error.code, error.message, error.cause], ["E_ACCOUNT_UNAVAILABLE", "E_ACCOUNT_UNAVAILABLE", undefined]);
      return true;
    }, JSON.stringify(change));
    assert.deepEqual(bad.log.released, [true]);
    bad.log.clients[0].emit("error", new Error("Connection terminated"));
    if (change.standby) assert.ok(!bad.log.statements.includes("INSERT"));
  }
});

test("proof expiry during the quota read refuses every write; fresh proof uses the final time", async () => {
  const verifier = syntheticVerifier();
  const writes = [];
  let at = NOW;
  const store = { async signIn(_request, decide) {
    const { value, write } = await decide({ used: null, accountId: null, pending: 0 }, async since => {
      assert.equal(since, at - POLICY.windowMs);
      await Promise.resolve();
      at++;
      return 0;
    });
    if (write) writes.push(write);
    return value;
  } };
  const { signIn } = service(store, verifier, { now: () => at });
  const expired = verifier.issue("expires-in-quota", { expiresAt: NOW + 1 });
  assert.deepEqual(await signIn({ proof: expired, ...digests("expired") }), { status: "unauthenticated" });
  assert.deepEqual(writes, []);
  const fresh = verifier.issue("fresh-after-quota", { expiresAt: NOW + 3 });
  assert.deepEqual(await signIn({ proof: fresh, ...digests("fresh") }), { status: "signed_in" });
  assert.equal(writes.length, 1);
  const [write] = writes;
  assert.deepEqual([write.at, write.expiresAt, write.idleExpiresAt],
    [NOW + 2, NOW + 2 + SESSION_MS, NOW + 2 + IDLE_MS]);
});
