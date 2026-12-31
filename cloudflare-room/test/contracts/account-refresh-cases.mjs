// Shared refresh scenarios over the account read rows. Every backend runs them.
import assert from "node:assert/strict";
import { IDLE_MS, IDLE_REFRESH_MS } from "../../src/account-workspace-read.mjs";
import { createAccountSessionRefresh } from "../../src/office-account-refresh.mjs";
import { NOW, hash, seed } from "./account-read-cases.mjs";

const HOUR = 3600000, ABSOLUTE = NOW + 12 * HOUR;
export const VIEWER = { tokenHash: hash("viewer"), accountId: "viewer", officeId: "office-a", roomId: "room-a" };
export const VIEWER_SESSION = { environment: "test", token_hash: hash("viewer") };

export const refresher = (driver, via = 0, extra = {}) => createAccountSessionRefresh({ store: driver.store(via),
  environment: "test", now: () => NOW, enabled: true, ...extra });
/** The read rows, with the viewer's idle deadline close enough that a read moves it. */
export async function seedDue(driver) {
  await seed(driver);
  // Still live for the few milliseconds the test clocks differ by.
  await driver.update("account_sessions", VIEWER_SESSION, { idle_expires_at: NOW + 1000 });
}
export const idleOf = async (driver, name = "viewer") => Number((await driver.session(hash(name))).idle_expires_at);

export const CASES = [
  ["off unless enabled: the store is never touched", async driver => {
    const store = { transact: () => assert.fail("Touched while disabled") };
    for (const enabled of [undefined, false, "true", 1]) {
      await assert.rejects(createAccountSessionRefresh({ store, environment: "test", now: () => NOW, enabled })
        .readWorkspaceAndRefresh(VIEWER), { code: "E_ACCOUNT_DISABLED" });
    }
    assert.throws(() => createAccountSessionRefresh({ store: driver.store(0), environment: "production", now: () => NOW }),
      TypeError);
  }],
  ["an approved read moves only the idle deadline, once", async driver => {
    await seedDue(driver);
    const before = await driver.session(hash("viewer"));
    const refresh = refresher(driver);
    assert.equal((await refresh.readWorkspaceAndRefresh(VIEWER)).status, "ok");
    const after = await driver.session(hash("viewer"));
    assert.deepEqual({ ...after, idle_expires_at: before.idle_expires_at }, before);
    assert.equal(Number(after.idle_expires_at), NOW + IDLE_MS);
    const rows = await driver.dump();
    assert.equal((await refresher(driver, 1).readWorkspaceAndRefresh(VIEWER)).status, "ok");
    assert.deepEqual(await driver.dump(), rows);
  }],
  ["small gains are skipped and the absolute expiry is the ceiling", async driver => {
    await seed(driver);
    const boundary = NOW + IDLE_MS - IDLE_REFRESH_MS;
    for (const [idle, expires, expected] of [[boundary + 1, ABSOLUTE, boundary + 1], [boundary, ABSOLUTE, NOW + IDLE_MS],
      [NOW + IDLE_MS + 1, ABSOLUTE, NOW + IDLE_MS + 1], [NOW + 1, NOW + 2, NOW + 2], [NOW + 1, NOW + 1, NOW + 1],
      [NOW + 1, NOW + 60000, NOW + 60000]]) {
      await driver.update("account_sessions", VIEWER_SESSION, { expires_at: ABSOLUTE, idle_expires_at: idle });
      await driver.update("account_sessions", VIEWER_SESSION, { expires_at: expires });
      assert.equal((await refresher(driver).readWorkspaceAndRefresh(VIEWER)).status, "ok");
      assert.equal(await idleOf(driver), expected, [idle - NOW, expires - NOW].join());
      assert.equal(Number((await driver.session(hash("viewer"))).expires_at), expires);
    }
  }],
  ["a refusal of any kind writes nothing", async driver => {
    await seed(driver);
    const before = await driver.dump();
    const refresh = refresher(driver);
    const refused = [
      ...["expired", "idle", "revoked", "gone", "nobody", "foreign", "prod-viewer"].map(name => ({ tokenHash: hash(name) })),
      { accountId: "owner-b" }, { accountId: undefined }, { officeId: "office-b", roomId: "room-b" },
      { roomId: "room-unmapped" }, { roomId: "room-b" }, { officeId: "office-none" }, { officeId: null }, { roomId: "" },
      { tokenHash: hash("pending"), accountId: "pending" }, { tokenHash: "x" },
      // Extra fields cannot choose the role, the deadline, the time or the environment.
      { officeId: "office-b", roomId: "room-b", role: "owner", idleExpiresAt: ABSOLUTE, at: 0, environment: "production" },
    ];
    for (const change of refused) {
      const result = await refresh.readWorkspaceAndRefresh({ ...VIEWER, ...change });
      assert.notEqual(result.status, "ok", JSON.stringify(change));
      assert.equal(result.workspace, undefined);
    }
    assert.deepEqual(await driver.dump(), before);
  }],
  ["concurrent refreshes from two instances write one forward move", async driver => {
    await seedDue(driver);
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) =>
      refresher(driver, i % 2, { now: () => NOW + i }).readWorkspaceAndRefresh(VIEWER)));
    // Whichever ran first wrote; every later one gained less than the threshold.
    assert.ok(results.every(result => result.status === "ok"));
    const idle = await idleOf(driver);
    assert.ok(idle >= NOW + IDLE_MS && idle <= NOW + IDLE_MS + 7, String(idle - NOW));
    // An instance whose clock lags never shortens it.
    await refresher(driver, 0, { now: () => NOW - HOUR }).readWorkspaceAndRefresh(VIEWER);
    assert.equal(await idleOf(driver), idle);
  }],
  ["after a restart the written deadline is read back", async driver => {
    await seedDue(driver);
    await refresher(driver).readWorkspaceAndRefresh(VIEWER);
    await driver.restart();
    assert.equal(await idleOf(driver), NOW + IDLE_MS);
    assert.equal((await refresher(driver, 1).readWorkspaceAndRefresh(VIEWER)).status, "ok");
  }],
];
