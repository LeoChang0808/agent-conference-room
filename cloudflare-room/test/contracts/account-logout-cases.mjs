// Shared logout scenarios over the account read rows.
import assert from "node:assert/strict";
import { createAccountLogout } from "../../src/office-account-logout.mjs";
import { NOW, ROWS, hash, seed } from "./account-read-cases.mjs";

export const proof = (name, accountId) => ({ tokenHash: hash(name), accountId, csrfHash: hash("csrf:" + name) });
export const VIEWER = proof("viewer", "viewer");
export const logouter = (driver, via = 0, extra = {}) => createAccountLogout({ store: driver.store(via),
  environment: "test", now: () => NOW, enabled: true, ...extra });
export const revokedAt = async (driver, name = "viewer") => {
  const value = (await driver.session(hash(name))).revoked_at;
  return value === null ? null : Number(value);
};

export const CASES = [
  ["off unless enabled: the store is never touched", async driver => {
    const store = { revoke: () => assert.fail("Touched while disabled") };
    for (const enabled of [undefined, false, "true", 1]) {
      await assert.rejects(createAccountLogout({ store, environment: "test", now: () => NOW, enabled }).logout(VIEWER),
        { code: "E_ACCOUNT_DISABLED" });
    }
    assert.throws(() => createAccountLogout({ store: driver.store(0), environment: "production", now: () => NOW }), TypeError);
  }],
  ["a token digest that is not canonical never reaches the store", async () => {
    const store = { revoke: () => assert.fail("Reached the store") };
    const logout = createAccountLogout({ store, environment: "test", now: () => NOW, enabled: true });
    for (const tokenHash of [undefined, null, "", "x", VIEWER.tokenHash.toUpperCase(), VIEWER.tokenHash + "\n", "\0".repeat(64),
      { toString: () => VIEWER.tokenHash }, [VIEWER.tokenHash]]) {
      assert.deepEqual(await logout.logout({ ...VIEWER, tokenHash }), { status: "unauthenticated" });
    }
  }],
  ["only the named session is revoked, once", async driver => {
    await seed(driver);
    const others = async () => Object.fromEntries(await Promise.all(ROWS.account_sessions
      .filter(row => row.environment === "test" && row.token_hash !== VIEWER.tokenHash)
      .map(async row => [row.token_hash, await driver.session(row.token_hash)])));
    const untouched = await others(), before = await driver.session(VIEWER.tokenHash);
    assert.deepEqual(await logouter(driver).logout(VIEWER), { status: "logged_out" });
    const after = await driver.session(VIEWER.tokenHash);
    assert.deepEqual({ ...after, revoked_at: null }, before);
    assert.equal(Number(after.revoked_at), NOW);
    assert.deepEqual(await others(), untouched);
    const rows = await driver.dump();
    // A repeat, later and from another instance, neither writes nor moves the time.
    assert.deepEqual(await logouter(driver, 1, { now: () => NOW + 5 }).logout(VIEWER), { status: "unauthenticated" });
    assert.deepEqual(await driver.dump(), rows);
    assert.deepEqual(await logouter(driver).logout(proof("second-device", "viewer")), { status: "logged_out" });
  }],
  ["wrong proof, account, session or format writes nothing", async driver => {
    await seed(driver);
    const before = await driver.dump();
    const logout = logouter(driver);
    const good = VIEWER.csrfHash;
    for (const csrfHash of [hash("csrf:owner-b"), hash("csrf:second-device"), good.toUpperCase(), good.slice(1), good + "0",
      good + "\n", " " + good.slice(1), good.slice(0, 63) + (good[63] === "0" ? "1" : "0"),
      (good[0] === "0" ? "1" : "0") + good.slice(1), "", undefined, null, { toString: () => good }, [good]]) {
      assert.deepEqual(await logout.logout({ ...VIEWER, csrfHash }), { status: "forbidden" }, JSON.stringify(csrfHash));
    }
    for (const change of [{ accountId: "owner-b" }, { accountId: undefined }, { accountId: "" },
      { tokenHash: VIEWER.tokenHash.toUpperCase() }, { tokenHash: VIEWER.tokenHash + "\n" }, { tokenHash: hash("nobody") },
      { tokenHash: undefined }, ...["expired", "idle", "revoked"].map(name => proof(name, "viewer")),
      proof("gone", "gone"), proof("foreign", "foreign"), proof("prod-viewer", "viewer"),
      // Extra fields cannot widen the scope.
      { ...proof("prod-viewer", "viewer"), environment: "production" }]) {
      assert.deepEqual(await logout.logout({ ...VIEWER, ...change }), { status: "unauthenticated" }, JSON.stringify(change));
    }
    assert.deepEqual(await logout.logout(), { status: "unauthenticated" });
    assert.deepEqual(await driver.dump(), before);
  }],
  ["concurrent logouts from two instances revoke exactly once", async driver => {
    await seed(driver);
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) =>
      logouter(driver, i % 2, { now: () => NOW + i }).logout(VIEWER)));
    assert.equal(results.filter(result => result.status === "logged_out").length, 1);
    assert.equal(results.filter(result => result.status === "unauthenticated").length, 7);
    assert.ok(await revokedAt(driver) >= NOW);
  }],
  ["the revocation survives a restart", async driver => {
    await seed(driver);
    await logouter(driver).logout(VIEWER);
    await driver.restart();
    assert.equal(await revokedAt(driver), NOW);
    assert.equal(await revokedAt(driver, "second-device"), null);
    assert.deepEqual(await logouter(driver, 1).logout(VIEWER), { status: "unauthenticated" });
  }],
];
