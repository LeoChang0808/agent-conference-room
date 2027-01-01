// Package K offline fixture: gateway -> signed link over a Unix socket in a temp directory (no TCP port) ->
// core (seat gate and events handler behind one router) -> P1 real-seat Test room, events runtime and the
// synthetic callback. The gateway side holds no database, events record or sealing key.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCoreSeatGateHandler, createCoreSeatGateNodeListener, CORE_SEAT_GATE_PATH } from "../src/office-core-seat-gate.mjs";
import { createCoreSeatGateClient } from "../src/office-core-seat-gate-client.mjs";
import { createEphemeralServiceIdentity } from "../src/office-core-service-identity.mjs";
import { createOfficeMcpGateway } from "../src/office-mcp-gateway.mjs";
import { createCoreEventsHandler, createCoreLinkRouter, CORE_EVENTS_PATH } from "../src/office-mcp-events-core.mjs";
import { createCoreEventsClient } from "../src/office-mcp-events-core-client.mjs";
import { createOfficeMcpEventsRuntime } from "../src/office-mcp-events-runtime.mjs";
import { createMemoryEventsBackend } from "../src/office-mcp-events-store.mjs";
import { createSyntheticCallback } from "../src/office-mcp-events-synthetic-callback.mjs";
import { DELIVERY_LIMITS, signatureValid } from "./contracts/mcp-events-delivery-cases.mjs";
import { DAY, EVENT_LIMITS, GATEWAY_LIMITS, HOST, TENANT, claudeReports, driver, seats, secret, session, sleep }
  from "./contracts/mcp-events-integration-world.mjs";
import { LIMITS, ROOM, setup } from "./contracts/room-seat-authority-cases.mjs";

const LINK = "core.link.invalid";
// A name the synthetic callback alone answers; it is never resolved or contacted anywhere.
const CALLBACK_HOST = "dot-callback.office-synthetic.net";
const CALLBACK = `https://${CALLBACK_HOST}/hooks/office`;
const CORE_LIMITS = { maxBodyBytes: 16384, maxInFlight: 4, callTimeoutMs: 15000, clockSkewMs: 5000, maxNonces: 1000 };
const EVENTS_CORE_LIMITS = { maxBodyBytes: 16384, maxInFlight: 4, callTimeoutMs: 15000, clockSkewMs: 5000, maxNonces: 1000 };
const realSleep = (ms, signal) => new Promise(resolve => {
  if (signal?.aborted) return resolve();
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});
const socketTransport = socketPath => (options, callback) => {
  const { hostname, port, ...rest } = options;
  return request({ ...rest, socketPath, agent: false, setHost: false }, callback);
};

async function world({ inspectWrap = inspect => inspect } = {}) {
  const room = await setup(driver);
  const directory = await mkdtemp(join(tmpdir(), "k-link-"));
  const socketPath = join(directory, "core.sock");
  const identity = createEphemeralServiceIdentity();
  const switches = { core: false, events: false };
  const now = () => room.clock.value;
  const callback = createSyntheticCallback({ hosts: [CALLBACK_HOST] });
  // Core: the room database, the events records and the sealing key live here only.
  const runtime = createOfficeMcpEventsRuntime({ enabled: true, killSwitch: () => switches.events, tenant: TENANT, ...ROOM,
    openStore: room.openStore, checkpoint: room.checkpoint, eventsBackend: createMemoryEventsBackend(), sealingKey: randomBytes(32),
    transport: callback.transport, resolve: callback.resolve,
    limits: { events: EVENT_LIMITS, delivery: DELIVERY_LIMITS, batchSize: 10, intervalMs: 60000 }, now, sleep });
  const seatGate = createCoreSeatGateHandler({ enabled: true, killSwitch: () => switches.core, openStore: room.openStore,
    checkpoint: room.checkpoint, now, sleep: realSleep, ...ROOM, identity, allowedHost: LINK,
    gateLimits: { limits: LIMITS, requestsPerMinute: 60, cursorTtlMs: 900000 }, limits: CORE_LIMITS });
  const coreLog = [];
  const eventsHandler = createCoreEventsHandler({ enabled: true, killSwitch: () => switches.events, identity, allowedHost: LINK,
    limits: EVENTS_CORE_LIMITS, inspect: inspectWrap(bearer => room.gate.inspect(bearer), room), route: runtime.route, now, sleep: realSleep,
    log: entry => coreLog.push(entry) });
  const router = createCoreLinkRouter({ [CORE_SEAT_GATE_PATH]: seatGate, [CORE_EVENTS_PATH]: eventsHandler });
  const server = createServer(createCoreSeatGateNodeListener(router, { maxBodyBytes: 16384, bodyTimeoutMs: 2000 }));
  await new Promise((resolve, reject) => server.once("error", reject).listen(socketPath, resolve));
  // Gateway: only the two signed clients; no store, backend or key.
  const transport = socketTransport(socketPath);
  const gate = createCoreSeatGateClient({ enabled: true, baseUrl: "http://" + LINK, identity,
    limits: { timeoutMs: 15000, maxOutstanding: 8, maxResponseBytes: 65536 }, now, transport });
  const events = createCoreEventsClient({ enabled: true, baseUrl: "http://" + LINK, identity,
    limits: { timeoutMs: 20000, maxOutstanding: 8, maxResponseBytes: 65536 }, now, transport });
  const gateway = createOfficeMcpGateway({ enabled: true, killSwitch: () => false, gate, allowedHost: HOST,
    bearerPattern: /^aot_[A-Za-z0-9_-]{43}$/, limits: GATEWAY_LIMITS, now, sleep: realSleep, events });
  return { room, runtime, callback, identity, switches, gateway, eventsHandler, coreLog, socketPath, transport,
    async close() {
      await new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections?.(); });
      await room.cleanup();
      await rm(directory, { recursive: true, force: true });
    } };
}
const subscribe = key => ({ name: "office.completion.ready", arguments: {}, delivery: { mode: "webhook", url: CALLBACK, secret: key }, cursor: null });

/** A hand-made link request, for the refusal cases. */
function signed(w, payload, { identity = w.identity, time = w.room.clock.value, nonce = randomBytes(16).toString("hex"), headers = {}, body,
  path = CORE_EVENTS_PATH } = {}) {
  const bytes = body ?? Buffer.from(JSON.stringify(payload));
  return { method: "POST", path, body: bytes, headers: { host: LINK, "content-type": "application/json",
    "x-office-service-key": identity.keyId, "x-office-service-time": String(time), "x-office-service-nonce": nonce,
    "x-office-service-signature": identity.sign({ method: "POST", path, time, nonce, body: bytes }), ...headers } };
}

test("gateway to core over the signed link: subscribe, a committed report, a signed synthetic delivery, Dot still pulls", async () => {
  const w = await world();
  try {
    const bearer = await seats(w.room);
    const dot = await session(w.gateway, bearer.dot);
    const claude = await session(w.gateway, bearer.claude);
    assert.deepEqual(dot.capabilities, { tools: {}, events: {} });
    assert.deepEqual(claude.capabilities, { tools: {} });
    assert.equal((await claude.rpc("events/subscribe", subscribe(secret()))).error.code, -32601, "core refuses a lead");
    assert.equal((await dot.rpc("events/list")).result.events.length, 1);
    const key = secret();
    const answer = await dot.rpc("events/subscribe", subscribe(key));
    const subscribed = answer.result;
    assert.ok(subscribed, JSON.stringify(answer) + JSON.stringify(w.coreLog.at(-1)));
    assert.match(subscribed.id, /^sub_/);
    assert.equal(w.callback.stats().verifications, 1);
    await claudeReports(w.room, bearer, "t1");
    await w.runtime.tick();
    const [receipt] = w.callback.receipts();
    const envelope = JSON.parse(receipt.body);
    assert.deepEqual(envelope.data, { taskId: "t1", officeEventId: "r3" });
    assert.equal(receipt.subscriptionId, subscribed.id);
    assert.ok(signatureValid(receipt.signature, key, receipt.id, receipt.timestamp, receipt.body));
    const inbox = await dot.call("office_inbox_read", { cursor: null, limit: 10 });
    assert.deepEqual(inbox.items.map(item => item.eventRef.eventId), ["a1", "a2", "r3"]);
    assert.deepEqual((await dot.rpc("events/unsubscribe", { name: "office.completion.ready", arguments: {}, delivery: { url: CALLBACK } })).result, {});
    assert.ok(w.coreLog.every(entry => Object.keys(entry).sort().join() === "method,reason,request,status"), "core logs carry no secret");
  } finally { await w.close(); }
});

test("core inspects the bearer itself: a credential revoked after the gateway's check is refused", async () => {
  let revokeNext = false;
  const w = await world({ inspectWrap: (inspect, room) => async bearer => {
    if (revokeNext) { revokeNext = false; await room.operator.issue({ seat: "dot", ttlMs: DAY }); }
    return inspect(bearer);
  } });
  try {
    const bearer = await seats(w.room);
    const dot = await session(w.gateway, bearer.dot);
    revokeNext = true; // The gateway's own inspection passed; core's first inspection finds Dot reissued.
    assert.equal((await dot.rpc("events/subscribe", subscribe(secret()))).error.code, -32601);
    assert.equal(w.callback.stats().verifications, 0, "no challenge for a refused bearer");
  } finally { await w.close(); }
});

test("the core events path takes only signed, exact requests", async () => {
  const w = await world();
  try {
    const bearer = await seats(w.room);
    const ok = { method: "events/list", bearer: bearer.dot, params: {} };
    assert.equal((await w.eventsHandler.handle(signed(w, ok))).status, 200);
    const other = createEphemeralServiceIdentity();
    const replay = signed(w, ok);
    assert.equal((await w.eventsHandler.handle(replay)).status, 200);
    for (const [request, status] of [
      [replay, 401],
      [signed(w, ok, { identity: other }), 401],
      [signed(w, ok, { time: w.room.clock.value - 60000 }), 401],
      [signed(w, ok, { headers: { host: "elsewhere.invalid" } }), 400],
      [signed(w, ok, { headers: { "x-forwarded-for": "1.2.3.4" } }), 400],
      [signed(w, ok, { headers: { authorization: "Bearer " + bearer.dot } }), 400],
      [signed(w, { ...ok, tenant: "tenant-personal-b" }), 400],
      [signed(w, { ...ok, roomId: "room-test-b" }), 400],
      [signed(w, { ...ok, method: "tools/call" }), 400],
      [signed(w, { ...ok, bearer: "syn-seat_" + "a".repeat(43) }), 400],
      [signed(w, null, { body: Buffer.from("not json") }), 400],
      [signed(w, ok, { path: CORE_SEAT_GATE_PATH }), 404],
    ]) {
      assert.equal((await w.eventsHandler.handle(request)).status, status);
    }
    // A signature for the events path is not valid on the seat-gate path, and the router keeps them apart.
    const seatPath = signed(w, ok);
    assert.equal((await createCoreLinkRouter({ [CORE_SEAT_GATE_PATH]: { handle: () => ({ status: 299 }) } }).handle({ ...seatPath })).status, 404);
    w.switches.events = true;
    assert.equal((await w.eventsHandler.handle(signed(w, ok))).status, 503);
    const dot = await session(w.gateway, bearer.dot);
    assert.equal((await dot.rpc("events/list")).error.code, -32603, "the gateway answers a fixed internal error");
    assert.ok((await dot.call("office_task_read", { taskId: "t-none" })).error, "tools still go through the seat gate");
  } finally { await w.close(); }
});

test("the events client refuses to build without explicit limits and forwards nothing when off", async () => {
  const identity = createEphemeralServiceIdentity();
  assert.throws(() => createCoreEventsClient({ enabled: true, baseUrl: "http://" + LINK, identity }), TypeError);
  assert.throws(() => createCoreEventsClient({ enabled: true, baseUrl: "https://" + LINK, identity,
    limits: { timeoutMs: 1000, maxOutstanding: 1, maxResponseBytes: 1024 } }), TypeError);
  let called = 0;
  const off = createCoreEventsClient({ enabled: false, baseUrl: "http://" + LINK, identity,
    limits: { timeoutMs: 1000, maxOutstanding: 1, maxResponseBytes: 1024 }, transport: () => { called++; throw new Error("no"); } });
  assert.equal(off.capability({ seat: "dot", scopes: ["office.inbox:read"] }), undefined);
  assert.equal((await off.handle({ method: "events/list", bearer: "aot_" + "a".repeat(43), params: {} })).error.code, -32601);
  assert.equal(called, 0);
  assert.throws(() => createSyntheticCallback({ hosts: ["localhost"] }), TypeError);
  const callback = createSyntheticCallback({ hosts: [CALLBACK_HOST] });
  await assert.rejects(callback.resolve("elsewhere.example"), { code: "ENOTFOUND" });
});
