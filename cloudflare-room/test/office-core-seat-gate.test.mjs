// The internal core seat-gate adapter and its client, over the in-memory room
// partition with the real P1 gate; see the shared cases. Loopback only.
import test from "node:test";
import { createMemoryTransactionFixture } from "../src/office-task-model.mjs";
import { createOfficeRoomStorageFixture } from "../src/office-room-storage-fixture.mjs";
import { coreSeatGateCases } from "./contracts/core-seat-gate-cases.mjs";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { EventEmitter } from "node:events";
import { createCoreSeatGateHandler, createCoreSeatGateNodeListener, CORE_LIMIT_BOUNDS } from "../src/office-core-seat-gate.mjs";
import { createCoreSeatGateClient, CLIENT_LIMIT_BOUNDS } from "../src/office-core-seat-gate-client.mjs";
import { createEphemeralServiceIdentity, createServiceIdentity } from "../src/office-core-service-identity.mjs";

const driver = {
  async fresh() {
    let storage = createMemoryTransactionFixture();
    return {
      openStore: scope => ({ transaction: work => createOfficeRoomStorageFixture({ storage, ...scope }).transaction(work) }),
      snapshot: async () => storage.snapshot(),
      async restore(snapshot) {
        storage = createMemoryTransactionFixture();
        await storage.transaction(async tx => { for (const [key, value] of Object.entries(snapshot)) await tx.put(key, value); });
      },
      records: async () => storage.snapshot(),
    };
  },
};

for (const [name, run] of Object.entries(coreSeatGateCases(driver))) test(name, run);


const ROOM = { environment: "test", officeId: "office-test-a", roomId: "room-test-a" };
const base = identity => ({ killSwitch: () => false, now: () => 0, sleep: async () => {}, identity, allowedHost: "core:8788",
  limits: { ...CORE_LIMIT_BOUNDS }, ...ROOM });

test("the core adapter is off unless enabled, builds no gate when off, and needs every limit", async () => {
  const identity = createEphemeralServiceIdentity();
  for (const enabled of [undefined, false, "true", 1]) {
    // No store or checkpoint at all: nothing is built, every request is 503.
    const handler = createCoreSeatGateHandler({ ...base(identity), enabled });
    assert.equal((await handler.handle({ method: "POST", path: "/internal/seat-gate/v1", headers: {}, body: Buffer.from("{}") })).status, 503);
  }
  assert.throws(() => createCoreSeatGateHandler({ ...base(identity), enabled: true }), /checkpoint|store/i);
  const { maxInFlight, ...missing } = CORE_LIMIT_BOUNDS;
  assert.throws(() => createCoreSeatGateHandler({ ...base(identity), limits: missing }), /limit/);
  assert.throws(() => createCoreSeatGateHandler({ ...base(identity), limits: { ...CORE_LIMIT_BOUNDS, maxInFlight: 65 } }), /limit/);
  assert.throws(() => createCoreSeatGateHandler({ ...base(identity), allowedHost: undefined }), /Host/);
  // The real-seat profile is fixed: a synthetic room is refused when the gate is built.
  assert.throws(() => createCoreSeatGateHandler({ ...base(identity), enabled: true, officeId: "office-syn-a", roomId: "room-syn-a",
    openStore: () => ({ transaction: async () => {} }), checkpoint: { read: async () => ({}) },
    gateLimits: { limits: {}, requestsPerMinute: 1, cursorTtlMs: 1 } }));
  for (const killSwitch of [() => true, () => undefined, () => { throw new Error("x"); }]) {
    const handler = createCoreSeatGateHandler({ ...base(identity), killSwitch });
    assert.equal((await handler.handle({ method: "POST", path: "/internal/seat-gate/v1", headers: {}, body: Buffer.from("{}") })).status, 503);
  }
});

test("the service identity never shows its key", () => {
  assert.throws(() => createServiceIdentity({ keyId: "svc-a", secret: Buffer.alloc(31) }), TypeError);
  assert.throws(() => createServiceIdentity({ keyId: "SVC", secret: Buffer.alloc(32) }), TypeError);
  const secret = Buffer.alloc(32, 9);
  const identity = createServiceIdentity({ keyId: "svc-a", secret });
  assert.equal(JSON.stringify(identity), '{"keyId":"svc-a"}');
  assert.ok(!Object.values(identity).some(value => Buffer.isBuffer(value)));
  const fields = { method: "POST", path: "/p", time: 1, nonce: "00".repeat(16), body: Buffer.from("{}") };
  const signature = identity.sign(fields);
  assert.equal(identity.verify({ ...fields, keyId: "svc-a" }, signature), true);
  assert.equal(identity.verify({ ...fields, keyId: "svc-a", time: 2 }, signature), false);
  assert.equal(identity.verify({ ...fields, keyId: "svc-b" }, signature), false);
});

test("the client is off unless enabled, fixes its base URL and bounds what it keeps open", async () => {
  const identity = createEphemeralServiceIdentity();
  const limits = { ...CLIENT_LIMIT_BOUNDS, maxOutstanding: 2, timeoutMs: 1000, maxResponseBytes: 64 };
  for (const baseUrl of ["https://core:8788", "http://core:8788/x", "http://u:p@core:8788", "http://core:8788/", "http://core:8788?a"]) {
    assert.throws(() => createCoreSeatGateClient({ enabled: true, baseUrl, identity, limits }), TypeError, baseUrl);
  }
  assert.throws(() => createCoreSeatGateClient({ enabled: true, baseUrl: "http://core:8788", identity, limits: { timeoutMs: 1 } }), /limit/);
  const off = createCoreSeatGateClient({ baseUrl: "http://core:8788", identity, limits, transport: () => assert.fail("sent") });
  await assert.rejects(off.inspect("aot_" + "a".repeat(43)), { code: "E_FEATURE_DISABLED" });
  // A transport that never answers: calls beyond maxOutstanding are refused without being sent.
  const sent = [];
  const silent = options => { const req = new EventEmitter(); req.end = () => sent.push(options); req.destroy = () => {}; return req; };
  const client = createCoreSeatGateClient({ enabled: true, baseUrl: "http://core:8788", identity, limits, transport: silent });
  const open = [client.readTask("aot_" + "a".repeat(43), { taskId: "t" }), client.readTask("aot_" + "a".repeat(43), { taskId: "t" })];
  await assert.rejects(client.readTask("aot_" + "a".repeat(43), { taskId: "t" }), { code: "E_CORE_BUSY", status: 503 });
  assert.equal(sent.length, 2);
  assert.deepEqual(Object.keys(sent[0].headers).sort(), ["content-length", "content-type", "host", "x-office-service-key",
    "x-office-service-nonce", "x-office-service-signature", "x-office-service-time"]);
  assert.equal(sent[0].agent, false);
  for (const call of open) await assert.rejects(call, { code: "E_OUTCOME_UNKNOWN", status: 504 });
  assert.equal(client.stats().outstanding, 0);
  // An oversized or malformed reply is an unknown outcome, never a result.
  const server = createServer((req, res) => { req.resume(); res.end(JSON.stringify({ result: "x".repeat(200) })); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const big = createCoreSeatGateClient({ enabled: true, baseUrl: `http://127.0.0.1:${server.address().port}`, identity, limits });
    await assert.rejects(big.write("aot_" + "a".repeat(43), {}), { code: "E_OUTCOME_UNKNOWN", status: 504 });
    await assert.rejects(big.inspect("aot_" + "a".repeat(43)), { code: "E_CORE_UNAVAILABLE", status: 503 });
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test("the node listener refuses chunked bodies, oversized bodies and repeated headers", async () => {
  const handler = { handle: async () => ({ status: 200, headers: {}, body: "{}" }) };
  const listener = createCoreSeatGateNodeListener(handler, { maxBodyBytes: 100, bodyTimeoutMs: 1000 });
  const server = createServer(listener);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const send = (headers, body) => new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: "127.0.0.1", port, method: "POST", path: "/internal/seat-gate/v1", headers, agent: false },
      res => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    req.on("error", reject);
    if (body === undefined) { req.write("{}"); req.end(); } else req.end(body);
  });
  try {
    assert.equal(await send({ "content-type": "application/json" }), 411);
    assert.equal(await send({ "content-length": "200" }, "x".repeat(200)), 413);
    assert.equal(await send([["content-length", "2"], ["x-office-service-key", "a"], ["x-office-service-key", "b"]].flat(), "{}"), 400);
    assert.equal(await send({ "content-length": "2" }, "{}"), 200);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test("N3 triage operations reach core only when the server passes a triage for its own room", async t => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const identity = createEphemeralServiceIdentity();
  const calls = [];
  const triage = { scope: { ...ROOM }, list: async bearer => { calls.push(["list", bearer]); return { requests: [], truncated: false }; },
    decide: async (bearer, input) => { calls.push(["decide", input]); if (input.decision === "decline") return { status: "declined" };
      throw Object.assign(new Error("E_DECISION_CONFLICT"), { code: "E_DECISION_CONFLICT", status: 409 }); } };
  const store = await driver.fresh();
  const sleep = (ms, signal) => new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });
  const options = { ...base(identity), enabled: true, now: Date.now, sleep, openStore: store.openStore, checkpoint: { read: async () => ({}) },
    gateLimits: { limits: { maxIdLength: 64, maxTextLength: 400, maxListItems: 8, maxRequestLength: 6000, maxPageSize: 50, maxAuditEntries: 500 },
      requestsPerMinute: 60, cursorTtlMs: 1000 } };
  assert.throws(() => createCoreSeatGateHandler({ ...options, triage: { ...triage, scope: { ...ROOM, roomId: "room-test-b" } } }), TypeError);
  const serve = async handler => {
    const path = join(mkdtempSync(join(tmpdir(), "core-triage-")), "core.sock");
    const server = createServer(createCoreSeatGateNodeListener(handler, { maxBodyBytes: 65536, bodyTimeoutMs: 2000 }));
    await new Promise(resolve => server.listen(path, resolve));
    const client = createCoreSeatGateClient({ enabled: true, baseUrl: "http://core:8788", identity,
      limits: { ...CLIENT_LIMIT_BOUNDS, timeoutMs: 5000 }, now: Date.now,
      transport: (opts, callback) => { const { hostname, port, ...rest } = opts; return httpRequest({ ...rest, socketPath: path, agent: false, setHost: false }, callback); } });
    return { client, close: () => new Promise(resolve => server.close(resolve)) };
  };
  const bearer = "aot_" + "d".repeat(43);
  const without = await serve(createCoreSeatGateHandler(options));
  try {
    await assert.rejects(without.client.triageList(bearer, {}), error => error.code === "E_OUTCOME_UNKNOWN", "no triage: refused as an unknown operation");
  } finally { await without.close(); }
  const withTriage = await serve(createCoreSeatGateHandler({ ...options, triage }));
  t.after(() => withTriage.close());
  assert.deepEqual(await withTriage.client.triageList(bearer, {}), { requests: [], truncated: false });
  assert.deepEqual(await withTriage.client.triageDecide(bearer, { requestId: "r", decision: "decline", reason: "x" }), { status: "declined" });
  await assert.rejects(withTriage.client.triageDecide(bearer, { requestId: "r", decision: "accept" }), { code: "E_DECISION_CONFLICT", status: 409 });
  await assert.rejects(withTriage.client.triageList(bearer, { extra: 1 }), error => error.code === "E_OUTCOME_UNKNOWN", "list takes no input");
  assert.deepEqual(calls.map(([name]) => name), ["list", "decide", "decide"]);
});
