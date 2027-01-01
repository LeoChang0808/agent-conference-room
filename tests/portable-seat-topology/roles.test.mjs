// The seat-fixture roles without Docker, a database or a network: handoff
// files, the kill switch, the package-A loader and the gateway as the harness
// sees it while unwired. Requests go to the gateway's handler in process.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { readWhenReady, writeOnce } from "./handoff.mjs";
import { fileKillSwitch } from "./kill-switch.mjs";
import { loadCoreAdapter, unwiredGate, PENDING_A_MODULES } from "./wiring.mjs";
import { buildGateway, gatewayGate, sleep } from "./gateway-role.mjs";
import { checkBoundary, checkIsolation, checkKillSwitch, checkUnwired } from "./harness-role.mjs";
import { NET } from "./fixture.mjs";

const run = promisify(execFile);
const bearer = seat => "aot_" + seat[0].repeat(43);
const BEARERS = { dot: bearer("d"), claude: bearer("c"), grok: bearer("g") };

/** The harness's sender, pointed at the gateway handler in this process. */
export const inProcess = gateway => async ({ method = "POST", path = "/mcp", headers = {}, body }) => {
  const lower = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  const response = await gateway.handle({ method, path, headers: { host: `${NET.gateway.alias}:${NET.gateway.port}`, ...lower },
    body: body === undefined ? undefined : Buffer.from(body) });
  return { status: response.status, headers: response.headers, text: response.body ?? "" };
};

test("handoff files are written once, owner-only, and read only when safe", async () => {
  const dir = await mkdtemp(join(tmpdir(), "seat-handoff-"));
  try {
    const path = join(dir, "secret");
    await writeOnce(path, "value");
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    await assert.rejects(writeOnce(path, "again"), { code: "EEXIST" });
    assert.equal(await readWhenReady(path, { waitMs: 100 }), "value");
    await symlink(path, join(dir, "link"));
    await assert.rejects(writeOnce(join(dir, "link"), "x"), { code: "EEXIST" });
    await chmod(path, 0o644);
    await assert.rejects(readWhenReady(path, { waitMs: 100 }), { code: "E_HANDOFF_UNSAFE" });
    await mkdir(join(dir, "folder"), { mode: 0o700 });
    await assert.rejects(readWhenReady(join(dir, "folder"), { waitMs: 100 }), { code: "E_HANDOFF_UNSAFE" });
    await assert.rejects(readWhenReady(join(dir, "missing"), { waitMs: 50, pollMs: 10 }), { code: "E_HANDOFF_TIMEOUT" });
    const later = readWhenReady(join(dir, "late"), { waitMs: 2000, pollMs: 10 });
    await writeOnce(join(dir, "late"), "arrived");
    assert.equal(await later, "arrived");
    for (const bad of [["relative", "x"], [join(dir, "big"), "x".repeat(8193)]]) await assert.rejects(writeOnce(...bad), TypeError);
    await assert.rejects(readWhenReady(path, { waitMs: 0 }), TypeError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the kill switch is a file outside the database, and fails closed when unreadable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "seat-control-"));
  try {
    const engaged = fileKillSwitch(dir);
    assert.equal(engaged(), false);
    await writeFile(join(dir, "kill"), "");
    assert.equal(engaged(), true);
    await rm(join(dir, "kill"));
    assert.equal(engaged(), false);
    assert.equal(fileKillSwitch(join(dir, "missing"))(), true);
    assert.throws(() => fileKillSwitch("relative"), TypeError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("package A is loaded only when all three of its modules are present", async () => {
  // The real tree is wired exactly when all three of A's modules are in it (at base 5916c4b, none are).
  const repo = fileURLToPath(new URL("../../", import.meta.url));
  assert.equal((await loadCoreAdapter()).wired, PENDING_A_MODULES.every(file => existsSync(join(repo, file))));
  assert.deepEqual(PENDING_A_MODULES, ["cloudflare-room/src/office-core-seat-gate.mjs",
    "cloudflare-room/src/office-core-seat-gate-client.mjs", "cloudflare-room/src/office-core-service-identity.mjs"]);
  const dir = await mkdtemp(join(tmpdir(), "seat-wiring-"));
  try {
    const src = join(dir, "src") + "/";
    await mkdir(src);
    await writeFile(join(src, "office-core-seat-gate.mjs"), "export const part = 'gate';");
    await writeFile(join(src, "office-core-seat-gate-client.mjs"), "export const part = 'client';");
    assert.equal((await loadCoreAdapter(pathToFileURL(src))).wired, false);
    await writeFile(join(src, "office-core-service-identity.mjs"), "export const part = 'identity';");
    const loaded = await loadCoreAdapter(pathToFileURL(src));
    assert.deepEqual([loaded.wired, loaded.gate.part, loaded.client.part, loaded.identity.part], [true, "gate", "client", "identity"]);
    // A broken module is an error, never taken for an absent one.
    const broken = join(dir, "broken") + "/";
    await mkdir(broken);
    for (const name of ["office-core-seat-gate.mjs", "office-core-seat-gate-client.mjs"]) await writeFile(join(broken, name), "export {};");
    await writeFile(join(broken, "office-core-service-identity.mjs"), "this is not javascript");
    await assert.rejects(loadCoreAdapter(pathToFileURL(broken)), SyntaxError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("unwired, the gateway refuses every seat but keeps its boundary and kill switch", async () => {
  const gate = await gatewayGate({ adapter: { wired: false } });
  for (const name of ["inspect", "write", "readTask", "readEvent", "readInbox", "ackInbox"]) {
    await assert.rejects(gate[name](BEARERS.dot, {}), { code: "E_CORE_UNAVAILABLE", status: 503 });
  }
  assert.deepEqual(Object.keys(unwiredGate()).sort(), ["ackInbox", "inspect", "readEvent", "readInbox", "readTask", "write"]);
  const control = await mkdtemp(join(tmpdir(), "seat-control-"));
  try {
    const logs = [];
    const gateway = buildGateway({ gate, enabled: true, paths: { control }, log: entry => logs.push(entry) });
    const send = inProcess(gateway);
    await checkBoundary(send, BEARERS);
    await checkUnwired(send, BEARERS);
    await checkKillSwitch(send, BEARERS, { control, wired: false });
    assert.ok(logs.some(entry => entry.reason === "off"));
    assert.ok(!JSON.stringify(logs).includes(BEARERS.dot));
    // Not enabled: everything is 503.
    const off = inProcess(buildGateway({ gate, enabled: false, paths: { control } }));
    assert.equal((await off({ headers: { authorization: "Bearer " + BEARERS.dot }, body: "{}" })).status, 503);
  } finally {
    await rm(control, { recursive: true, force: true });
  }
});

test("the isolation check fails on any name or route that should not exist", async () => {
  const none = async () => { throw Object.assign(new Error("x"), { code: "ENOTFOUND" }); };
  await checkIsolation({ resolve: none, reach: async () => false });
  await assert.rejects(checkIsolation({ resolve: async name => name === "postgres" ? { address: "10.0.0.2" } : none(),
    reach: async () => false }), { step: "resolves:postgres" });
  await assert.rejects(checkIsolation({ resolve: none, reach: async () => true }), { step: "egress" });
});

test("the sleep used by the gateway never rejects", async () => {
  const controller = new AbortController();
  const waiting = sleep(60000, controller.signal);
  controller.abort();
  assert.equal(await waiting, undefined);
  assert.equal(await sleep(1, undefined), undefined);
});

test("the entry point refuses any unknown role and prints only usage", async () => {
  const entry = fileURLToPath(new URL("./role.mjs", import.meta.url));
  for (const args of [[], ["bogus"], ["core", "extra"], ["ready"], ["ready", "bogus"]]) {
    const result = await run(process.execPath, [entry, ...args]).then(() => ({ code: 0 }), error => error);
    assert.equal(result.code, 2, args.join(" "));
    assert.match(result.stderr, /^usage: /);
  }
  const ready = await run(process.execPath, [entry, "ready", "core"]).then(() => ({ code: 0 }), error => error);
  assert.equal(ready.code, 1);
});
