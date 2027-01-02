// Real-seat Test authority over the in-memory room partition; see the shared cases.
import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryTransactionFixture } from "../src/office-task-model.mjs";
import { createOfficeRoomStorageFixture } from "../src/office-room-storage-fixture.mjs";
import { runSeatOperatorCommand } from "../src/office-room-seat-operator-cli.mjs";
import { composeArgs } from "../../ops/seat-test-runtime/ops.mjs";
import { ROOM, setup, seatAuthorityCases } from "./contracts/room-seat-authority-cases.mjs";

const driver = {
  async fresh() {
    let storage = createMemoryTransactionFixture();
    return {
      openStore: scope => {
        // Resolved per transaction, so a restore swaps the backend under every open port.
        const port = () => createOfficeRoomStorageFixture({ storage, ...scope });
        return { transaction: work => port().transaction(work) };
      },
      snapshot: async () => storage.snapshot(),
      async restore(snapshot) {
        storage = createMemoryTransactionFixture();
        await storage.transaction(async tx => { for (const [key, value] of Object.entries(snapshot)) await tx.put(key, value); });
      },
      records: async () => storage.snapshot(),
    };
  },
};

for (const [name, run] of Object.entries(seatAuthorityCases(driver))) test(name, run);

test("local seat status shows valid, exact expiry, and revocation under the existing operator boundary", async t => {
  const room = await setup(driver);
  t.after(room.cleanup);
  await assert.rejects(room.operator.status(), { code: "E_QUARANTINED" });
  await room.operator.init();
  const { expiresAt } = await room.operator.issue({ seat: "dot", ttlMs: 1000 });
  await room.operator.issue({ seat: "claude", ttlMs: 2000 });
  await room.operator.revoke({ seat: "claude" });
  const read = async () => {
    const before = await room.snapshot();
    let stdout = "", stderr = "";
    const code = await runSeatOperatorCommand(["status"], { operator: room.operator,
      stdout: { write: text => { stdout += text; } }, stderr: { write: text => { stderr += text; } } });
    assert.equal(code, 0);
    assert.equal(stderr, "");
    assert.doesNotMatch(stdout, /grantRef|digest|epoch|secret|aot_|scopes|office-test|room-test/);
    assert.deepEqual(await room.snapshot(), before);
    return JSON.parse(stdout);
  };
  const row = (report, seat) => report.seats.find(s => s.seat === seat);
  const first = await read();
  assert.deepEqual(row(first, "dot"), { seat: "dot", grantState: "valid", expiresAt });
  assert.equal(row(first, "claude").grantState, "revoked");
  assert.deepEqual(row(first, "grok"), { seat: "grok", grantState: "not_issued", expiresAt: null });
  room.clock.value = expiresAt;
  assert.equal(row(await read(), "dot").grantState, "expired");
  room.clock.value += 2000;
  assert.equal(row(await read(), "claude").grantState, "revoked");
  assert.deepEqual(composeArgs(["seat", "status"])[0].slice(-3), ["operator", "seat", "status"]);
  assert.equal(composeArgs(["seat", "status", "--room", "room-test-other"]), null);

  const isolated = room.operatorOf(() => ({ transaction: async work => work({ get: async () => undefined }) }));
  await assert.rejects(isolated.status(), { code: "E_QUARANTINED" });
});

test("authority status respects the earlier grant expiry and refuses a damaged or pending authority", async t => {
  const room = await setup(driver);
  t.after(room.cleanup);
  await room.operator.init();
  await room.operator.issue({ seat: "grok", ttlMs: 1000 });
  // Corrupt or narrow the grant as if a restored partition had different data.
  const store = room.openStore({ ...ROOM, enabled: true });
  const expiresAt = room.clock.value + 500;
  await store.transaction(async tx => {
    const active = await tx.get("seat-credential-active:grok");
    const credential = await tx.get("seat-credential:" + active.digest);
    const grant = await tx.get("grant:" + credential.grantRef);
    await tx.put("grant:" + credential.grantRef, { ...grant, expiresAt });
  });
  room.clock.value = expiresAt;
  assert.deepEqual((await room.operator.status()).seats.find(s => s.seat === "grok"), {
    seat: "grok", grantState: "expired", expiresAt,
  });
  const prev = await room.checkpoint.read();
  await room.checkpoint.write({ generation: prev.generation + 1, state: "pending",
    intent: { op: "issue", seat: "dot", id: "a".repeat(32) } });
  await assert.rejects(room.operator.status(), { code: "E_QUARANTINED" });
});
