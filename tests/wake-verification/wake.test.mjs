// The wake scenarios over the in-memory backend: the current task service, kick,
// worker and Dot recovery, with a simulated bridge and Dot host. No database,
// network, account or agent.
import test from "node:test";
import { createMemoryTransactionFixture } from "../../cloudflare-room/src/office-task-model.mjs";
import { createRoomStoragePort } from "../../cloudflare-room/src/office-room-storage-port.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CASES } from "./wake-cases.mjs";
import { createWakeWorld, until } from "./harness.mjs";

const prefix = room => `office:v2:test:office-syn-a:room-syn-${room}:`;

function memoryDriver() {
  const memory = createMemoryTransactionFixture();
  return {
    openStore: () => scope => createRoomStoragePort({ storage: { transaction: work => memory.transaction(work) }, ...scope }),
    records: async room => Object.fromEntries(Object.entries(memory.snapshot())
      .filter(([key]) => key.startsWith(prefix(room))).map(([key, value]) => [key.slice(prefix(room).length), value])),
  };
}

for (const [name, run] of CASES) test("wake: " + name, () => run(memoryDriver()));

test("the evidence checker reads one file and exits 0 only for a causal wake", async () => {
  const driver = memoryDriver();
  const world = await createWakeWorld(driver);
  const loop = world.worker.run();
  await until(() => world.clock.pending().length === 1);
  await world.prepare();
  const result = await world.report();
  for (let i = 0; i < 3000 && !(world.bridge.acked === 1 && world.dot.idle() && world.events.some(e => e.kind === "turn-end")); i++) {
    await new Promise(resolve => setTimeout(resolve, 1));
    const [next] = world.clock.pending();
    if (next !== undefined && next <= 100) world.clock.advance(next);
  }
  await world.worker.stop();
  await loop;
  const dir = mkdtempSync(join(tmpdir(), "wake-evidence-"));
  const good = join(dir, "good.json"), ack = join(dir, "ack.json");
  const evidence = await world.evidence();
  writeFileSync(good, JSON.stringify(evidence));
  writeFileSync(ack, JSON.stringify({ ...evidence, events: evidence.events.filter(e => ["commit", "transport"].includes(e.kind)),
    final: { receipts: {}, starts: {}, readies: {} } }));
  const cli = join(dirname(fileURLToPath(import.meta.url)), "verify-evidence.mjs");
  const id = world.deliveryIdOf(result.event.seq);
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  // The harness's run is synthetic: the CLI reports it and still exits 1.
  const synthetic = run(good, id);
  assert.equal(synthetic.status, 1);
  assert.equal(JSON.parse(synthetic.stdout).verdict, "synthetic-causal-wake");
  // A real mechanism name is blocked: the CLI supports none today, so it cannot exit 0.
  const named = join(dir, "named.json");
  writeFileSync(named, JSON.stringify({ ...evidence, setup: { ...evidence.setup, wake: "test-mechanism" } }));
  const blocked = run(named, id);
  assert.equal(blocked.status, 1);
  assert.equal(JSON.parse(blocked.stdout).code, "E_UNSUPPORTED_WAKE");
  const only = run(ack, id);
  assert.equal(only.status, 1);
  assert.equal(JSON.parse(only.stdout).code, "E_ACK_IS_NOT_ACCEPTANCE");
  for (const args of [[], [good], [good, "bad id!"], [join(dir, "missing.json"), id], [dir, id], [good, id, "extra"]]) {
    const bad = run(...args);
    assert.equal(bad.status, 2, JSON.stringify(args));
    assert.equal(bad.stdout, "");
  }
});
