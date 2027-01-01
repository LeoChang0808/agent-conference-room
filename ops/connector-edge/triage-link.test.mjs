// N5: Dot's triage of owner task requests (N3) through the real-provider connector edge: the edge process (real
// config, no injected gate) reaches core's triage only over core's edge link socket, with core events on and off.
// Core is the in-memory P1 real-seat Test room; its triage here is a stand-in that judges the bearer with the room's
// own P1 gate (Dot only, scope, revocation, expiry), as N3's triage does inside its transaction. No database, TCP
// port or network; fictional bearers, keys, client, callback and requests.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, chown, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { OfficeAuthError } from "../../cloudflare-room/src/office-auth-fixture.mjs";
import { newEdgeLinkKeyText } from "../../cloudflare-room/src/office-edge-link-key.mjs";
import { GATEWAY_PROTOCOL_VERSIONS } from "../../cloudflare-room/src/office-mcp-gateway.mjs";
import { createOfficeMcpEventsRuntime } from "../../cloudflare-room/src/office-mcp-events-runtime.mjs";
import { createMemoryEventsBackend } from "../../cloudflare-room/src/office-mcp-events-store.mjs";
import { createSyntheticCallback } from "../../cloudflare-room/src/office-mcp-events-synthetic-callback.mjs";
import { DELIVERY_LIMITS } from "../../cloudflare-room/test/contracts/mcp-events-delivery-cases.mjs";
import { EVENT_LIMITS, TENANT, driver, seats, sleep } from "../../cloudflare-room/test/contracts/mcp-events-integration-world.mjs";
import { ROOM, setup } from "../../cloudflare-room/test/contracts/room-seat-authority-cases.mjs";
import { edgeLinkPaths, startEdgeLink } from "../seat-test-runtime/edge-link.mjs";
import { loadEdgeConfig, startConnectorEdge } from "./edge.mjs";

const ROOT = process.getuid() === 0;
const EDGE_GID = ROOT ? 64532 : process.getgid();
const IDS = ROOT ? { uid: 0, gid: 0 } : { uid: process.getuid(), gid: 2147480000 };
if (ROOT && !process.getgroups().includes(EDGE_GID)) process.setgroups([...process.getgroups(), EDGE_GID]);
const HOST = "office-test.example.invalid";
const BINDING = { tenant: TENANT, officeId: ROOM.officeId, roomId: ROOM.roomId };
const REQUEST_ID = "11111111-1111-4111-8111-111111111111";
const DECISION = { requestId: REQUEST_ID, decision: "accept", tasks: [{ assignee: "claude", title: "Fictional task",
  acceptance: [{ id: "c1", check: "A fictional check", evidence: "A fictional evidence" }] }] };
const TRIAGE_TOOLS = ["office_task_request_decide", "office_task_requests_pending"];
const realSleep = (ms, signal) => new Promise(resolve => {
  if (signal?.aborted) return resolve();
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});

/** Stand-in for N3's triage: Dot and the scope are judged by the room's own P1 gate on every call. */
function standInTriage(room) {
  const calls = [];
  const dot = async (bearer, scope) => {
    const who = await room.gate.inspect(bearer);
    if (who.seat !== "dot" || !who.scopes.includes(scope)) throw new OfficeAuthError("E_FORBIDDEN", 403);
  };
  return { calls, triage: Object.freeze({ scope: { ...ROOM },
    list: async bearer => { await dot(bearer, "office.task:read"); calls.push(["list"]);
      return { requests: [{ requestId: REQUEST_ID, title: "Fictional request", description: "", createdAt: 1 }], truncated: false }; },
    decide: async (bearer, input) => { await dot(bearer, "office.task:write"); calls.push(["decide", input]);
      return { requestId: input.requestId, status: "accepted", taskIds: [`tr-${input.requestId}-1`], replayed: false }; } }) };
}

async function world({ events, coreTriage, edgeTriage }) {
  const room = await setup(driver);
  const now = () => room.clock.value;
  const root = await mkdtemp(join(tmpdir(), "n5-edge-triage-"));
  await chmod(root, 0o755);
  const paths = edgeLinkPaths(join(root, "core"));
  await mkdir(paths.dir, { recursive: true });
  if (ROOT) await chown(paths.dir, 0, EDGE_GID);
  await chmod(paths.dir, 0o2710);
  const keyText = newEdgeLinkKeyText(BINDING);
  await mkdir(join(root, "core/secrets/edge-link"), { recursive: true, mode: 0o700 });
  await writeFile(paths.key, keyText, { mode: 0o600 });
  await mkdir(join(root, "core/secrets/link"), { recursive: true, mode: 0o700 });
  const linkSecret = join(root, "core/secrets/link/key.json");
  await writeFile(linkSecret, JSON.stringify({ keyId: "svc-seat-test-0a0b0c0d", secret: randomBytes(32).toString("base64url") }), { mode: 0o600 });
  const dirs = {};
  for (const name of ["s", "control", "key", "dotpair"]) { dirs[name] = join(root, "edge", name); await mkdir(dirs[name], { recursive: true, mode: 0o700 }); }
  await chmod(join(root, "edge"), 0o700);
  await writeFile(join(dirs.key, "key.json"), keyText, { mode: 0o600 });
  await writeFile(join(dirs.control, "run"), "");
  const env = { CONNECTOR_EDGE_ENABLED: "true", CONNECTOR_EDGE_PUBLIC_HOST: HOST, CONNECTOR_EDGE_SOCKET: join(dirs.s, "edge.sock"),
    CONNECTOR_EDGE_CONTROL: dirs.control, CONNECTOR_EDGE_CORE_SOCKET: paths.socket, CONNECTOR_EDGE_CORE_UID: String(IDS.uid),
    CONNECTOR_EDGE_CORE_GID: String(EDGE_GID), CONNECTOR_EDGE_CORE_VOLUME: "ai-office-edge-link-test-0a1b2c3d",
    CONNECTOR_EDGE_SERVICE_KEY: join(dirs.key, "key.json"), CONNECTOR_EDGE_DOT_OAUTH: "true", CONNECTOR_EDGE_DOT_CLIENT_ID: "aioffice-dot-fictional",
    CONNECTOR_EDGE_DOT_REDIRECT_URI: "https://chatgpt.com/aioffice-fictional-test-callback", CONNECTOR_EDGE_DOT_PAIRING: join(dirs.dotpair, "pairing.json"),
    CONNECTOR_EDGE_TENANT: BINDING.tenant, CONNECTOR_EDGE_OFFICE_ID: BINDING.officeId, CONNECTOR_EDGE_ROOM_ID: BINDING.roomId,
    ...(edgeTriage ? { CONNECTOR_EDGE_TASK_TRIAGE: "true" } : {}) };
  const runtime = events ? (() => {
    const callback = createSyntheticCallback({ hosts: ["dot-callback.office-synthetic.net"] });
    return createOfficeMcpEventsRuntime({ enabled: true, killSwitch: () => false, tenant: TENANT, ...ROOM, openStore: room.openStore,
      checkpoint: room.checkpoint, eventsBackend: createMemoryEventsBackend(), sealingKey: randomBytes(32), transport: callback.transport,
      resolve: callback.resolve, limits: { events: EVENT_LIMITS, delivery: DELIVERY_LIMITS, batchSize: 10, intervalMs: 60000 }, now, sleep });
  })() : null;
  const stand = standInTriage(room);
  const core = await startEdgeLink({ settings: { gid: EDGE_GID, tenant: TENANT, ...(coreTriage ? { triage: true } : {}) }, paths,
    linkSocket: join(root, "core/link/core.sock"), linkSecret, room: ROOM, eventsTenant: events ? TENANT : null, openStore: room.openStore,
    checkpoint: room.checkpoint, eventsRoute: runtime?.route ?? null, triage: coreTriage ? stand.triage : null, killSwitch: () => false, now,
    sleep: realSleep, ids: IDS });
  const edge = await startConnectorEdge(loadEdgeConfig(env), { now });
  const bearer = await seats(room);
  return { room, bearer, calls: stand.calls, socket: env.CONNECTOR_EDGE_SOCKET, core,
    cleanup: async () => { await edge.close(); await core.close(); await room.cleanup(); await rm(root, { recursive: true, force: true }); } };
}

function mcp(socketPath, bearer, message, session) {
  const body = JSON.stringify(message);
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method: "POST", path: "/mcp", headers: { host: HOST, "x-forwarded-proto": "https",
      authorization: `Bearer ${bearer}`, "content-type": "application/json", accept: "application/json, text/event-stream",
      "content-length": Buffer.byteLength(body), ...(session ? { "mcp-session-id": session.id, "mcp-protocol-version": session.version } : {}) } }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(body);
  });
}
async function open(socketPath, bearer) {
  const init = await mcp(socketPath, bearer, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: GATEWAY_PROTOCOL_VERSIONS.at(-1),
    capabilities: {}, clientInfo: { name: "fixture", version: "1" } } });
  assert.equal(init.status, 200);
  const session = { id: init.headers["mcp-session-id"], version: JSON.parse(init.body).result.protocolVersion };
  await mcp(socketPath, bearer, { jsonrpc: "2.0", method: "notifications/initialized" }, session);
  let next = 2;
  const rpc = async (method, params) => { const r = await mcp(socketPath, bearer, { jsonrpc: "2.0", id: next++, method, params }, session);
    return r.status === 200 ? JSON.parse(r.body) : { httpStatus: r.status }; };
  return { capabilities: JSON.parse(init.body).result.capabilities, rpc,
    tools: async () => (await rpc("tools/list", {})).result.tools.map(tool => tool.name).filter(name => TRIAGE_TOOLS.includes(name)).sort(),
    call: (name, args) => rpc("tools/call", { name, arguments: args }) };
}
const payload = reply => JSON.parse(reply.result.content[0].text);

for (const events of [false, true]) {
  test(`core events ${events ? "on" : "off"}: Dot lists and decides through the edge and the edge link; leads never reach the triage`, async () => {
    const w = await world({ events, coreTriage: true, edgeTriage: true });
    try {
      const dot = await open(w.socket, w.bearer.dot);
      if (events) assert.equal((await dot.rpc("events/list", {})).result.events.length, 1, "core's events run beside the triage");
      assert.deepEqual(await dot.tools(), TRIAGE_TOOLS);
      assert.deepEqual(payload(await dot.call("office_task_requests_pending", {})).requests.map(entry => entry.requestId), [REQUEST_ID]);
      const decided = payload(await dot.call("office_task_request_decide", DECISION));
      assert.deepEqual([decided.status, decided.taskIds], ["accepted", [`tr-${REQUEST_ID}-1`]]);
      assert.deepEqual(w.calls, [["list"], ["decide", DECISION]], "core's triage got exactly the edge's shape-checked input");
      // A lead sees no triage tool and a call by name reaches nothing.
      const claude = await open(w.socket, w.bearer.claude);
      assert.deepEqual(await claude.tools(), []);
      const refused = await claude.call("office_task_request_decide", DECISION);
      assert.ok(refused.error || refused.result?.isError, JSON.stringify(refused));
      // The edge checks the shape before core (core's triage decides the rest again): an extra field, a malformed
      // request ID or a decline without its reason never leaves the edge.
      for (const bad of [{ ...DECISION, extra: 1 }, { requestId: "not-a-uuid", decision: "decline", reason: "No" },
        { requestId: REQUEST_ID, decision: "decline" }]) {
        const answer = await dot.call("office_task_request_decide", bad);
        assert.ok(answer.error || answer.result?.isError, JSON.stringify(bad));
      }
      assert.equal(w.calls.length, 2);
      // Revoked in core: the next call is refused by core's own inspection before the triage.
      await w.room.operator.revoke({ seat: "dot" });
      assert.equal((await dot.call("office_task_requests_pending", {})).httpStatus, 401);
      assert.equal(w.calls.length, 2);
    } finally { await w.cleanup(); }
  });
}

test("an expired Dot credential is refused by core; nothing reaches the triage", async () => {
  const w = await world({ events: false, coreTriage: true, edgeTriage: true });
  try {
    const dot = await open(w.socket, w.bearer.dot);
    assert.equal(payload(await dot.call("office_task_requests_pending", {})).requests.length, 1);
    w.room.clock.value += 86400000 + 1;
    assert.equal((await dot.call("office_task_requests_pending", {})).httpStatus, 401);
    assert.deepEqual(w.calls, [["list"]]);
  } finally { await w.cleanup(); }
});

test("both switches are needed: edge on with core off reaches no triage; core on with edge off lists no tool", async () => {
  const coreOff = await world({ events: true, coreTriage: false, edgeTriage: true });
  try {
    assert.equal(coreOff.core.triage, false);
    const dot = await open(coreOff.socket, coreOff.bearer.dot);
    assert.deepEqual(await dot.tools(), TRIAGE_TOOLS, "the edge lists them, but core has no triage on its edge link");
    const answer = await dot.call("office_task_requests_pending", {});
    assert.ok(answer.error || answer.result?.isError, JSON.stringify(answer));
    assert.deepEqual(coreOff.calls, []);
  } finally { await coreOff.cleanup(); }
  const edgeOff = await world({ events: false, coreTriage: true, edgeTriage: false });
  try {
    const dot = await open(edgeOff.socket, edgeOff.bearer.dot);
    assert.deepEqual(await dot.tools(), []);
    const answer = await dot.call("office_task_requests_pending", {});
    assert.ok(answer.error || answer.result?.isError, JSON.stringify(answer));
    assert.deepEqual(edgeOff.calls, []);
  } finally { await edgeOff.cleanup(); }
});

test("the edge's triage switch: absent or exactly true, and only beside the Dot client", () => {
  const base = { CONNECTOR_EDGE_ENABLED: "true", CONNECTOR_EDGE_PUBLIC_HOST: HOST, CONNECTOR_EDGE_SOCKET: "/run/e/edge.sock",
    CONNECTOR_EDGE_CONTROL: "/run/c", CONNECTOR_EDGE_CORE_SOCKET: "/run/l/core.sock", CONNECTOR_EDGE_CORE_UID: "999",
    CONNECTOR_EDGE_CORE_GID: "64532", CONNECTOR_EDGE_CORE_VOLUME: "ai-office-edge-link-test-0a1b2c3d", CONNECTOR_EDGE_SERVICE_KEY: "/run/k/key.json" };
  const dot = { CONNECTOR_EDGE_DOT_OAUTH: "true", CONNECTOR_EDGE_DOT_CLIENT_ID: "aioffice-dot-fictional",
    CONNECTOR_EDGE_DOT_REDIRECT_URI: "https://chatgpt.com/aioffice-fictional-test-callback", CONNECTOR_EDGE_DOT_PAIRING: "/run/p/pairing.json",
    CONNECTOR_EDGE_TENANT: TENANT, CONNECTOR_EDGE_OFFICE_ID: ROOM.officeId, CONNECTOR_EDGE_ROOM_ID: ROOM.roomId };
  assert.equal(loadEdgeConfig({ ...base, ...dot }).triage, false, "off by default");
  assert.equal(loadEdgeConfig({ ...base, ...dot, CONNECTOR_EDGE_TASK_TRIAGE: "true" }).triage, true);
  for (const value of ["TRUE", "1", "false", ""]) {
    assert.throws(() => loadEdgeConfig({ ...base, ...dot, CONNECTOR_EDGE_TASK_TRIAGE: value }), { reason: "task_triage" }, value);
  }
  assert.throws(() => loadEdgeConfig({ ...base, CONNECTOR_EDGE_TASK_TRIAGE: "true" }), { reason: "task_triage_dot" });
});

test("core's edge link takes a triage exactly when asked for, and only its own room's", async () => {
  const room = await setup(driver);
  const root = await mkdtemp(join(tmpdir(), "n5-edge-triage-core-"));
  try {
    const paths = edgeLinkPaths(join(root, "core"));
    const common = { paths, linkSocket: join(root, "core/link/core.sock"), linkSecret: join(root, "none.json"), room: ROOM,
      openStore: room.openStore, checkpoint: room.checkpoint, killSwitch: () => false, now: () => room.clock.value, sleep: realSleep, ids: IDS };
    const { triage } = standInTriage(room);
    await assert.rejects(startEdgeLink({ ...common, settings: { gid: EDGE_GID, tenant: TENANT, triage: true } }), { code: "E_EDGE_LINK_TRIAGE" });
    await assert.rejects(startEdgeLink({ ...common, settings: { gid: EDGE_GID, tenant: TENANT }, triage }), { code: "E_EDGE_LINK_TRIAGE" });
    const { createEdgeLinkHandler } = await import("../seat-test-runtime/edge-link.mjs");
    const identity = { keyId: "k", verify: () => false };
    assert.throws(() => createEdgeLinkHandler({ identity, killSwitch: () => false, openStore: room.openStore, checkpoint: room.checkpoint, room: ROOM,
      now: common.now, sleep: realSleep, triage: { ...triage, scope: { ...ROOM, roomId: "room-test-other" } } }), TypeError);
  } finally {
    await room.cleanup();
    await rm(root, { recursive: true, force: true });
  }
});
