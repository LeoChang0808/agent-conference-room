// Shared account read scenarios and their synthetic rows. The same rows go to
// every backend and to the D1 query used as the reference.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createAccountReadRepository } from "../../src/office-account-read.mjs";

export const NOW = Date.parse("2030-01-01T00:00:00Z");
export const hash = value => createHash("sha256").update("synthetic-test-only:" + value).digest("hex");
const HOUR = 3600000;

// Parent tables first. Every value is synthetic.
const session = (environment, name, account, extra = {}) => ({ environment, token_hash: hash(name), account_id: account,
  csrf_hash: hash("csrf:" + name), expires_at: NOW + 12 * HOUR, idle_expires_at: NOW + HOUR, revoked_at: null, ...extra });
const member = (environment, office, account, role, revoked = null) =>
  ({ environment, office_id: office, account_id: account, role, revoked_at: revoked });
const room = (environment, office, id, title, revision) =>
  ({ environment, office_id: office, room_id: id, title, status: "open", revision, synthetic: 1 });

export const ROWS = {
  accounts: [["test", "viewer"], ["test", "owner-b"], ["test", "pending"], ["test", "gone", 1], ["production", "viewer"],
    ["production", "foreign"]].map(([environment, account_id, revoked_at = null]) => ({ environment, account_id, revoked_at })),
  account_offices: [["test", "office-a"], ["test", "office-b"], ["production", "office-a"], ["production", "office-p"]]
    .map(([environment, office_id]) => ({ environment, office_id })),
  account_memberships: [member("test", "office-a", "viewer", "viewer"), member("test", "office-b", "owner-b", "owner"),
    member("test", "office-a", "gone", "owner"), member("test", "office-b", "viewer", "member", 0),
    member("production", "office-a", "viewer", "owner"), member("production", "office-p", "viewer", "owner")],
  account_room_projections: [room("test", "office-a", "room-a", "Synthetic A", 4),
    room("test", "office-a", "room-unmapped", "Unmapped", 5), room("test", "office-b", "room-b", "Synthetic B secret", 6),
    room("production", "office-a", "room-a", "Production A secret", 7),
    room("production", "office-p", "room-p", "Production only secret", 8)],
  account_workspace_mappings: [["test", "office-a", "room-a"], ["test", "office-b", "room-b"],
    ["production", "office-a", "room-a"], ["production", "office-p", "room-p"]]
    .map(([environment, office_id, room_id]) => ({ environment, office_id, room_id })),
  account_sessions: [session("test", "viewer", "viewer"), session("test", "second-device", "viewer"),
    session("test", "owner-b", "owner-b"), session("test", "pending", "pending"), session("test", "gone", "gone"),
    session("test", "expired", "viewer", { expires_at: NOW, idle_expires_at: NOW }),
    session("test", "idle", "viewer", { idle_expires_at: NOW }),
    session("test", "revoked", "viewer", { revoked_at: 0 }),
    session("test", "almost", "viewer", { expires_at: NOW + 1, idle_expires_at: NOW + 1 }),
    session("production", "foreign", "foreign"), session("production", "prod-viewer", "viewer")],
};
export const SESSIONS = ["viewer", "second-device", "owner-b", "pending", "gone", "expired", "idle", "revoked", "almost",
  "foreign", "prod-viewer", "nobody"];
export const OFFICES = ["office-a", "office-b", "office-p", "office-none"];
export const ROOMS = ["room-a", "room-b", "room-p", "room-unmapped", "room-none"];
const ACCOUNT_OF = Object.fromEntries(ROWS.account_sessions.filter(row => row.environment === "test")
  .map(row => [row.token_hash, row.account_id]));

export async function seed(driver) {
  for (const [table, rows] of Object.entries(ROWS)) for (const row of rows) await driver.insert(table, row);
}

export function repository(driver, via = 0, extra = {}) {
  return createAccountReadRepository({ source: driver.source(via), environment: "test", now: () => NOW,
    enabled: true, ...extra });
}
const ask = (repo, name, officeId = "office-a", roomId = "room-a", accountId = ACCOUNT_OF[hash(name)] ?? "viewer") =>
  repo.readWorkspace({ tokenHash: hash(name), accountId, officeId, roomId });
const OK_A = { status: "ok", workspace: { synthetic: true, officeId: "office-a", roomId: "room-a", title: "Synthetic A",
  status: "open", revision: 4 } };

export const CASES = [
  ["off unless enabled: the storage is never touched", async driver => {
    const source = { read: () => assert.fail("Read while disabled") };
    for (const enabled of [undefined, false, "true", 1]) {
      const repo = createAccountReadRepository({ source, environment: "test", now: () => NOW, enabled });
      await assert.rejects(ask(repo, "viewer"), { code: "E_ACCOUNT_DISABLED", status: 404 });
      await assert.rejects(repo.readSession({ tokenHash: hash("viewer") }), { code: "E_ACCOUNT_DISABLED" });
    }
    for (const environment of ["production", undefined, "Test"]) {
      assert.throws(() => createAccountReadRepository({ source: driver.source(0), environment, now: () => NOW }), TypeError);
    }
  }],
  ["an approved account reads exactly the approved fields of its room", async driver => {
    await seed(driver);
    const repo = repository(driver);
    for (const name of ["viewer", "second-device", "almost"]) assert.deepEqual(await ask(repo, name), OK_A);
    assert.deepEqual(await repo.readSession({ tokenHash: hash("viewer") }), { accountId: "viewer" });
    assert.equal((await ask(repo, "owner-b", "office-b", "room-b")).workspace.title, "Synthetic B secret");
  }],
  ["expired, idle, revoked, unknown and disabled accounts are all unauthenticated", async driver => {
    await seed(driver);
    const repo = repository(driver);
    for (const name of ["expired", "idle", "revoked", "gone", "nobody", "foreign", "prod-viewer"]) {
      assert.deepEqual(await ask(repo, name), { status: "unauthenticated" }, name);
      assert.equal(await repo.readSession({ tokenHash: hash(name) }), null, name);
    }
    for (const tokenHash of [undefined, null, "", "A".repeat(64), "a".repeat(63), { toString: () => hash("viewer") }]) {
      assert.deepEqual(await repo.readWorkspace({ tokenHash, accountId: "viewer", officeId: "office-a", roomId: "room-a" }),
        { status: "unauthenticated" });
    }
    assert.deepEqual(await repo.readWorkspace(), { status: "unauthenticated" });
    // The deadlines are exclusive: one millisecond later the last one is over.
    assert.deepEqual(await ask(repository(driver, 0, { now: () => NOW + 1 }), "almost"), { status: "unauthenticated" });
  }],
  ["the account must be the session's own", async driver => {
    await seed(driver);
    const repo = repository(driver);
    for (const accountId of ["owner-b", "pending", "nobody", null]) {
      assert.deepEqual(await ask(repo, "viewer", "office-a", "room-a", accountId), { status: "unauthenticated" });
    }
  }],
  ["another office, room or environment is forbidden and returns nothing of it", async driver => {
    await seed(driver);
    const repo = repository(driver);
    const forbidden = { status: "forbidden" };
    for (const [office, id] of [["office-b", "room-b"], ["office-a", "room-b"], ["office-b", "room-a"],
      ["office-a", "room-unmapped"], ["office-p", "room-p"], ["office-none", "room-a"], ["office-a", "room-none"],
      [null, null], ["office-a", null], [undefined, "room-a"], ["", ""], ["office-a\0", "room-a"], ["office-a", "\uD800"],
      ["o".repeat(201), "room-a"], [["office-a"], "room-a"], ["office-a' OR '1'='1", "room-a"]]) {
      assert.deepEqual(await repo.readWorkspace({ tokenHash: hash("viewer"), accountId: "viewer", officeId: office, roomId: id }),
        forbidden, JSON.stringify([office, id]));
    }
    assert.deepEqual(await ask(repo, "pending"), forbidden);
  }],
  ["revocation is seen by the next read", async driver => {
    await seed(driver);
    const reader = repository(driver, 1);
    const steps = [
      ["account_memberships", { environment: "test", office_id: "office-a", account_id: "viewer" }, "forbidden"],
      ["account_sessions", { environment: "test", token_hash: hash("viewer") }, "unauthenticated"],
      ["accounts", { environment: "test", account_id: "viewer" }, "unauthenticated"],
    ];
    for (const [table, key, status] of steps) {
      assert.deepEqual(await ask(reader, "viewer"), OK_A);
      await driver.update(table, key, { revoked_at: NOW });
      assert.equal((await ask(reader, "viewer")).status, status, table);
      await driver.update(table, key, { revoked_at: null });
    }
    await driver.remove("account_workspace_mappings", { environment: "test", office_id: "office-a" });
    assert.deepEqual(await ask(reader, "viewer"), { status: "forbidden" });
  }],
  ["reads change nothing, also after a restart", async driver => {
    await seed(driver);
    const before = await driver.dump();
    for (let round = 0; round < 2; round++) {
      const repo = repository(driver, round);
      for (const name of SESSIONS) {
        await repo.readSession({ tokenHash: hash(name) });
        for (const office of OFFICES) await ask(repo, name, office, "room-a");
      }
      assert.deepEqual(await driver.dump(), before);
      await driver.restart();
    }
    assert.deepEqual(await ask(repository(driver), "viewer"), OK_A);
  }],
  ["unavailable, slow or malformed storage denies without any detail", async driver => {
    await seed(driver);
    const snapshot = await driver.source(0).read({ environment: "test", tokenHash: hash("viewer"), officeId: "office-a",
      roomId: "room-a" });
    const broken = [
      () => Promise.reject(new Error("password=synthetic-secret host=db.internal")),
      () => { throw new Error("Synthetic sync failure"); },
      () => new Promise(() => {}),
      async () => undefined,
      async () => ({}),
      ...[["session", { ...snapshot.session, expiresAt: Infinity }], ["session", { ...snapshot.session, revokedAt: undefined }],
        ["session", { ...snapshot.session, accountId: "" }], ["account", {}], ["membership", { role: "admin", revokedAt: null }],
        ["membership", undefined], ["mappedRoomId", 1], ["room", { ...snapshot.room, status: "deleted" }],
        ["room", { ...snapshot.room, revision: -1 }], ["room", { ...snapshot.room, synthetic: true }]]
        .map(([key, value]) => async () => ({ ...snapshot, [key]: value })),
    ];
    const expect = error => {
      assert.deepEqual([error.code, error.status, error.message, error.cause],
        ["E_ACCOUNT_UNAVAILABLE", 503, "E_ACCOUNT_UNAVAILABLE", undefined]);
      return true;
    };
    for (const read of broken) {
      const repo = createAccountReadRepository({ source: { read }, environment: "test", now: () => NOW, timeoutMs: 100,
        enabled: true });
      await assert.rejects(ask(repo, "viewer"), expect, String(read));
    }
    for (const now of [() => NaN, () => { throw new Error("Synthetic clock"); }]) {
      await assert.rejects(ask(repository(driver, 0, { now }), "viewer"), expect);
    }
  }],
];
