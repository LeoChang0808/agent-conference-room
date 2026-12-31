// The shared contract in real local workerd: two Worker isolates in front of one
// SQLite Durable Object. Synthetic data, loopback only, cf and telemetry off.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { CASES } from "./contracts/room-storage-port-cases.mjs";

async function durableDriver(t) {
  const persist = await mkdtemp(join(tmpdir(), "office-s2-port-"));
  let mf, workers;
  t.after(async () => {
    try {
      await mf?.dispose();
    } finally {
      await rm(persist, { recursive: true, force: true });
    }
  });
  const worker = (name, durable) => ({
    name,
    compatibilityDate: "2026-12-17",
    rootPath: fileURLToPath(new URL("../", import.meta.url)),
    modules: [
      "test/fixtures/office-room-storage-port-worker.mjs",
      "test/contracts/room-storage-port-programs.mjs",
      "src/office-room-storage-port.mjs",
    ].map(path => ({ type: "ESModule", path })),
    durableObjects: { ROOMS: { className: "SyntheticPortStore", useSQLite: true, ...durable } },
  });
  async function start() {
    if (mf) await mf.dispose();
    mf = new Miniflare(convertV4MiniflareOptions({
      host: "127.0.0.1", port: 0, cf: false, telemetry: { enabled: false },
      resourcePersistencePath: persist,
      workers: [worker("port-a", {}), worker("port-b", { scriptName: "port-a" })],
    }));
    workers = [await mf.getWorker("port-a"), await mf.getWorker("port-b")];
  }
  async function call(via, body) {
    const response = await workers[via].fetch("http://port-fixture.invalid/", { method: "POST", body: JSON.stringify(body) });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }
  await start();
  return {
    run: (via, room, program, args, options) => call(via, { action: "run", room, program, args, ...options }),
    probe: scope => call(0, { action: "probe", scope }),
    seed: entries => call(0, { action: "seed", entries }),
    snapshot: async () => (await call(0, { action: "snapshot" })).result,
    restart: start,
  };
}

test("room storage port contract on a real local Durable Object", async t => {
  for (const [name, run] of CASES) await t.test(name, async s => run(await durableDriver(s)));
});
