// Shared login admission configuration, input rules, deadlines and failures, without a database.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createPgAccountLoginAdmissionStore } from "../src/office-account-login-admission-pg.mjs";
import { createAccountLoginAdmission } from "../src/office-account-login-admission.mjs";
import { NOW } from "./contracts/account-read-cases.mjs";

const LOGIN_MS = 300_000;
const sha = value => createHash("sha256").update(value).digest("hex");
const reached = () => assert.fail("Reached the store");
const untouched = { admit: reached, purge: reached };
const BASE = Object.freeze({ limit: 3, environment: "test", now: () => NOW, enabled: true });
const make = (store = untouched, extra = {}) => createAccountLoginAdmission({ store, ...BASE, ...extra });
const request = (extra = {}) => ({ method: "google", browserHash: sha("a"), bootstrapExpiry: NOW + LOGIN_MS, ...extra });

/**
 * An in-memory store with the PG store's shape. `waits.lock` and `waits.count`
 * run where the real store would wait for the gate and for the count.
 */
function memoryStore() {
  const state = { admissions: [], generations: new Map(), waits: {}, calls: 0 };
  state.admit = async ({ browserHash }, decide) => {
    state.calls++;
    await state.waits.lock?.();
    const generation = state.generations.get(browserHash) ?? null;
    const { value, write } = await decide(generation && { ...generation }, async at => {
      await state.waits.count?.();
      return state.admissions.filter(slot => slot.expiresAt > at).length;
    });
    if (write === null) return value;
    if (state.admissions.some(slot => slot.id === write.admissionId)) throw new Error("duplicate key");
    state.admissions.push({ id: write.admissionId, method: write.method, expiresAt: write.slotExpiresAt });
    state.generations.set(browserHash, { method: write.method, expiresAt: write.expiresAt });
    return value;
  };
  state.purge = async (_, decide) => {
    const { staleBefore } = decide();
    state.admissions = state.admissions.filter(slot => slot.expiresAt > staleBefore);
  };
  return state;
}

test("off by default and only a synthetic, explicitly bounded configuration", async () => {
  for (const enabled of [undefined, false, "true", 1]) {
    const admission = make(untouched, { enabled });
    await assert.rejects(admission.admit(request()), { code: "E_ACCOUNT_DISABLED" });
    await assert.rejects(admission.purge(), { code: "E_ACCOUNT_DISABLED" });
  }
  for (const change of [{ environment: "production" }, { environment: undefined }, { limit: undefined }, { limit: 0 },
    { limit: 1_000_000 }, { limit: "3" }, { limit: 1.5 }, { timeoutMs: 0 }, { timeoutMs: 10001 }, { now: undefined },
    { store: {} }, { store: { admit() {} } }, { newAdmissionId: "fixed" }]) {
    assert.throws(() => createAccountLoginAdmission({ store: untouched, ...BASE, ...change }), TypeError, JSON.stringify(change));
  }
  assert.throws(() => createPgAccountLoginAdmissionStore({}), TypeError);
});

test("unknown methods, malformed digests and dead browser values reach no storage", async () => {
  const admission = make();
  for (const change of [{ method: "link" }, { method: undefined }, { method: "Google" }, { browserHash: "x" },
    { browserHash: sha("a").toUpperCase() }, { browserHash: 7 }, { bootstrapExpiry: null }, { bootstrapExpiry: "1" },
    { bootstrapExpiry: NOW }, { bootstrapExpiry: NOW + LOGIN_MS + 60_001 }, { bootstrapExpiry: NOW + 0.5 }]) {
    assert.deepEqual(await admission.admit(request(change)), { status: "stale" }, JSON.stringify(change));
  }
});

test("admits, binds one method per generation and never outlives the browser value", async () => {
  const store = memoryStore();
  let clock = NOW;
  const admission = make(store, { now: () => clock });
  const expiry = NOW + LOGIN_MS + 50_000;
  const first = await admission.admit(request({ bootstrapExpiry: expiry }));
  assert.equal(first.status, "admitted");
  assert.equal(first.expiresAt, NOW + LOGIN_MS);
  assert.deepEqual(await admission.admit(request({ method: "email", bootstrapExpiry: expiry })), { status: "busy" });
  clock = NOW + 1000;
  const again = await admission.admit(request({ bootstrapExpiry: expiry }));
  assert.deepEqual([again.status, again.expiresAt], ["admitted", NOW + LOGIN_MS]);
  clock = NOW + LOGIN_MS;
  const other = await admission.admit(request({ method: "email", bootstrapExpiry: expiry }));
  assert.deepEqual([other.status, other.expiresAt], ["admitted", expiry]);
  assert.equal(store.admissions.length, 3);
  const short = await make(memoryStore()).admit(request({ bootstrapExpiry: NOW + 1000 }));
  assert.deepEqual([short.status, short.expiresAt], ["admitted", NOW + 1000]);
});

test("the browser value is judged again after the gate and after the count", async () => {
  for (const wait of ["lock", "count"]) {
    const store = memoryStore();
    let clock = NOW;
    store.waits[wait] = async () => { clock = NOW + LOGIN_MS; };
    assert.deepEqual(await make(store, { now: () => clock }).admit(request()), { status: "stale" }, wait);
    assert.deepEqual([store.admissions.length, store.generations.size], [0, 0], wait);
  }
});

test("the write is stamped with the instant after the count", async () => {
  const store = memoryStore();
  let clock = NOW;
  const admission = make(store, { now: () => clock });
  const expiry = NOW + LOGIN_MS + 60_000;
  await admission.admit(request({ bootstrapExpiry: expiry }));
  // The generation is live at the gate and expires during the count: a fresh one starts then.
  clock = NOW + LOGIN_MS - 1;
  store.waits.count = async () => { clock = NOW + LOGIN_MS + 10; };
  const result = await admission.admit(request({ bootstrapExpiry: expiry }));
  assert.deepEqual([result.status, result.expiresAt], ["admitted", expiry]);
  assert.equal(store.admissions.at(-1).expiresAt, NOW + LOGIN_MS + 10 + LOGIN_MS);
});

test("the shared limit counts both methods and a refusal writes nothing", async () => {
  const store = memoryStore();
  const admission = make(store);
  const results = [];
  for (let i = 0; i < 5; i++) results.push((await admission.admit(request({ method: i % 2 ? "email" : "google",
    browserHash: sha("b" + i) }))).status);
  assert.deepEqual(results, ["admitted", "admitted", "admitted", "limited", "limited"]);
  assert.deepEqual([store.admissions.length, store.generations.size], [3, 3]);
});

test("a bad or duplicate admission id, a failing or hanging store is unavailable", async () => {
  for (const newAdmissionId of [() => "", () => "a b", () => 7, () => "x".repeat(65), () => { throw new Error("no"); }]) {
    const store = memoryStore();
    await assert.rejects(make(store, { newAdmissionId }).admit(request()), { code: "E_ACCOUNT_UNAVAILABLE" });
    assert.equal(store.admissions.length, 0);
  }
  const store = memoryStore();
  const fixed = make(store, { newAdmissionId: () => "fixed-id" });
  assert.equal((await fixed.admit(request())).status, "admitted");
  await assert.rejects(fixed.admit(request({ browserHash: sha("c") })), { code: "E_ACCOUNT_UNAVAILABLE" });
  assert.equal(store.generations.size, 1);
  for (const admit of [async () => { throw new Error("down"); }, () => new Promise(() => {})]) {
    await assert.rejects(make({ admit, purge: admit }, { timeoutMs: 50 }).admit(request()), { code: "E_ACCOUNT_UNAVAILABLE" });
  }
  // A clock that is not a time fails closed.
  await assert.rejects(make(memoryStore(), { now: () => NaN }).admit(request()), { code: "E_ACCOUNT_UNAVAILABLE" });
});

test("a clock that steps back cannot reopen a window", async () => {
  const store = memoryStore();
  let clock = NOW + 10_000;
  const admission = make(store, { now: () => clock, limit: 1 });
  assert.equal((await admission.admit(request({ bootstrapExpiry: NOW + LOGIN_MS }))).status, "admitted");
  clock = NOW;
  assert.equal((await admission.admit(request({ browserHash: sha("z"), bootstrapExpiry: NOW + LOGIN_MS }))).status, "limited");
});
