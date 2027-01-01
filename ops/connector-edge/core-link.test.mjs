// Package M, the edge end to end: the connector edge process (real config, no injected gate) reaches core only over
// core's edge link socket, in temporary directories. Core is the in-memory P1 real-seat Test room with its events
// runtime. No TCP port, no network, fictional bearers, keys, client and callback.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, chown, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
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
// As root, this process joins the made-up edge group, as the edge container does with group_add.
if (ROOT && !process.getgroups().includes(EDGE_GID)) process.setgroups([...process.getgroups(), EDGE_GID]);
const HOST = "office-test.example.invalid";
const BINDING = { tenant: TENANT, officeId: ROOM.officeId, roomId: ROOM.roomId };
const DOT_CLIENT = "aioffice-dot-fictional", DOT_REDIRECT = "https://chatgpt.com/aioffice-fictional-test-callback";
const realSleep = (ms, signal) => new Promise(resolve => {
  if (signal?.aborted) return resolve();
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});

async function world() {
  const room = await setup(driver);
  const now = () => room.clock.value;
  const root = await mkdtemp(join(tmpdir(), "m-edge-e2e-"));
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
    CONNECTOR_EDGE_CORE_GID: String(EDGE_GID), CONNECTOR_EDGE_CORE_VOLUME: "ai-office-edge-link-test-0a1b2c3d", CONNECTOR_EDGE_SERVICE_KEY: join(dirs.key, "key.json"),
    CONNECTOR_EDGE_DOT_OAUTH: "true", CONNECTOR_EDGE_DOT_CLIENT_ID: DOT_CLIENT, CONNECTOR_EDGE_DOT_REDIRECT_URI: DOT_REDIRECT,
    CONNECTOR_EDGE_DOT_PAIRING: join(dirs.dotpair, "pairing.json"), CONNECTOR_EDGE_TENANT: BINDING.tenant,
    CONNECTOR_EDGE_OFFICE_ID: BINDING.officeId, CONNECTOR_EDGE_ROOM_ID: BINDING.roomId };
  const callback = createSyntheticCallback({ hosts: ["dot-callback.office-synthetic.net"] });
  const runtime = createOfficeMcpEventsRuntime({ enabled: true, killSwitch: () => false, tenant: TENANT, ...ROOM, openStore: room.openStore,
    checkpoint: room.checkpoint, eventsBackend: createMemoryEventsBackend(), sealingKey: randomBytes(32), transport: callback.transport,
    resolve: callback.resolve, limits: { events: EVENT_LIMITS, delivery: DELIVERY_LIMITS, batchSize: 10, intervalMs: 60000 }, now, sleep });
  const startCore = () => startEdgeLink({ settings: { gid: EDGE_GID, tenant: TENANT }, paths, linkSocket: join(root, "core/link/core.sock"), linkSecret,
    room: ROOM, eventsTenant: TENANT, openStore: room.openStore, checkpoint: room.checkpoint, eventsRoute: runtime.route,
    killSwitch: () => false, now, sleep: realSleep, ids: IDS });
  return { room, now, root, paths, dirs, env, startCore, cleanup: async () => { await room.cleanup(); await rm(root, { recursive: true, force: true }); } };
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
  if (init.status !== 200) return { status: init.status };
  const session = { id: init.headers["mcp-session-id"], version: JSON.parse(init.body).result.protocolVersion };
  await mcp(socketPath, bearer, { jsonrpc: "2.0", method: "notifications/initialized" }, session);
  let next = 2;
  return { status: 200, capabilities: JSON.parse(init.body).result.capabilities,
    rpc: async (method, params) => { const r = await mcp(socketPath, bearer, { jsonrpc: "2.0", id: next++, method, params }, session);
      return r.status === 200 ? JSON.parse(r.body) : { httpStatus: r.status }; } };
}

test("the edge process reaches core only through the edge link: Dot tools and events, Claude tools only", async () => {
  const w = await world();
  let core, edge;
  try {
    core = await w.startCore();
    edge = await startConnectorEdge(loadEdgeConfig(w.env), { now: w.now });
    const bearer = await seats(w.room);
    const dot = await open(w.env.CONNECTOR_EDGE_SOCKET, bearer.dot);
    assert.equal(dot.status, 200);
    assert.deepEqual(dot.capabilities, { tools: {}, events: {} });
    assert.equal((await dot.rpc("events/list", {})).result.events.length, 1);
    const read = await dot.rpc("tools/call", { name: "office_task_read", arguments: { taskId: "t-none" } });
    assert.equal(read.result.isError, true, "a real seat-gate answer from core");
    const claude = await open(w.env.CONNECTOR_EDGE_SOCKET, bearer.claude);
    assert.deepEqual(claude.capabilities, { tools: {} });
    assert.equal((await claude.rpc("events/list", {})).error.code, -32601);
    // Revoked in core: the next call is refused by core's own inspection.
    await w.room.operator.revoke({ seat: "dot" });
    assert.equal((await dot.rpc("events/list", {})).httpStatus, 401);
    // Core gone: every call fails; the edge has no other way to core.
    await core.close();
    core = null;
    const gone = await claude.rpc("tools/call", { name: "office_task_read", arguments: { taskId: "t-none" } });
    // The gateway fails closed: any inspect failure (here E_CORE_UNAVAILABLE from the client) answers 401.
    assert.equal(gone.httpStatus, 401);
  } finally {
    await edge?.close();
    await core?.close();
    await w.cleanup();
  }
});

test("the edge refuses to start without a safe core socket, the edge group or a key for its room", async () => {
  const w = await world();
  let core;
  try {
    // A start that should have been refused is closed at once, so a missed refusal fails instead of hanging.
    const startEdge = env => startConnectorEdge(loadEdgeConfig({ ...w.env, ...env }), { now: w.now })
      .then(async edge => { await edge.close(); throw Object.assign(new Error("started"), { reason: "started" }); });
    await assert.rejects(startEdge({}), { reason: "core_socket_missing" }, "core not running");
    core = await w.startCore();
    await assert.rejects(startEdge({ CONNECTOR_EDGE_CORE_UID: String(IDS.uid + 1) }), { reason: "core_socket_unsafe" }, "another owner");
    await assert.rejects(startEdge({ CONNECTOR_EDGE_CORE_GID: "64999" }), { reason: "core_group" }, "not in that group");
    if (ROOT) {
      await chown(w.paths.socket, 1234, EDGE_GID);
      await assert.rejects(startEdge({}), { reason: "core_socket_unsafe" }, "a socket of another owner in core's directory");
      await chown(w.paths.socket, IDS.uid, EDGE_GID);
    }
    await chmod(w.paths.socket, 0o666);
    await assert.rejects(startEdge({}), { reason: "core_socket_unsafe" }, "a socket anyone can open");
    await chmod(w.paths.socket, 0o660);
    await chmod(w.paths.dir, 0o2730);
    await assert.rejects(startEdge({}), { reason: "core_socket_unsafe" }, "a directory the group can write");
    await chmod(w.paths.dir, 0o2710);
    const other = join(w.dirs.key, "other.json");
    await writeFile(other, newEdgeLinkKeyText({ ...BINDING, roomId: "room-test-b" }), { mode: 0o600 });
    await assert.rejects(startEdge({ CONNECTOR_EDGE_SERVICE_KEY: other }), { reason: "service_key_room" }, "a key for another room");
    const edge = await startConnectorEdge(loadEdgeConfig(w.env), { now: w.now });
    await edge.close();
  } finally {
    await core?.close();
    await w.cleanup();
  }
});
