// Shared fixture for package I: the real P1 real-seat Test room (operator, checkpoint and seat gate over the
// in-memory room store), the MCP gateway with the events route, and the events runtime over a given events
// backend, with a fake callback (mock transport, fake DNS). Nothing leaves the process.
import { randomBytes } from "node:crypto";
import { createOfficeMcpGateway, GATEWAY_PROTOCOL_VERSIONS } from "../../src/office-mcp-gateway.mjs";
import { createMemoryEventsBackend } from "../../src/office-mcp-events-store.mjs";
import { createOfficeMcpEventsRuntime } from "../../src/office-mcp-events-runtime.mjs";
import { ownerDigest } from "../../src/office-mcp-events-delivery.mjs";
import { createMemoryTransactionFixture } from "../../src/office-task-model.mjs";
import { createOfficeRoomStorageFixture } from "../../src/office-room-storage-fixture.mjs";
import { DELIVERY_LIMITS, mockTransport } from "./mcp-events-delivery-cases.mjs";
import { ROOM, setup } from "./room-seat-authority-cases.mjs";

export const BASE = "5c2578e307de71b4a8c893483fb15bf6e02fd3c0";
export const DAY = 86400000;
export const HOST = "mcp.test.invalid";
export const LATEST = GATEWAY_PROTOCOL_VERSIONS.at(-1);
export const TENANT = "tenant-company-a";
export const CALLBACK = "https://receiver.example.net/mcp-events/cbI";
export const HOSTS = { "receiver.example.net": [{ address: "203.0.114.10", family: 4 }] };
export const EVENT_LIMITS = { defaultTtlMs: 3600000, maxTtlMs: DAY, minTtlMs: 60000, verificationCacheMs: 600000,
  maxSubscriptionsPerOwner: 4, rotationMs: 300000, maxReplayEvents: 50 };
export const GATEWAY_LIMITS = { maxBodyBytes: 8192, requestsPerMinute: 120, failedAuthPerMinute: 20, maxSessions: 16,
  maxSessionsPerCredential: 4, maxPendingPerCredential: 8, sessionIdleMs: 600000, sessionMaxMs: 3600000, callTimeoutMs: 20000 };
export const sleep = (ms, signal) => new Promise(resolve => {
  if (signal?.aborted) return resolve();
  signal?.addEventListener("abort", resolve, { once: true });
});

export const driver = {
  async fresh() {
    const storage = createMemoryTransactionFixture();
    return {
      openStore: scope => ({ transaction: work => createOfficeRoomStorageFixture({ storage, ...scope }).transaction(work) }),
      records: async () => storage.snapshot(),
    };
  },
};

export const rpc = (id, method, params) => ({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
export function mcpRequest(message, { bearer, session, version }) {
  const headers = { host: HOST, authorization: "Bearer " + bearer, "content-type": "application/json",
    accept: "application/json, text/event-stream" };
  if (session) headers["mcp-session-id"] = session;
  if (version) headers["mcp-protocol-version"] = version;
  return { method: "POST", path: "/mcp", headers, body: Buffer.from(JSON.stringify(message)) };
}
export async function session(gateway, bearer) {
  const init = await gateway.handle(mcpRequest(rpc(1, "initialize", { protocolVersion: LATEST, capabilities: {},
    clientInfo: { name: "fixture", version: "1" } }), { bearer }));
  if (init.status !== 200) return { status: init.status };
  const id = init.headers["mcp-session-id"], body = JSON.parse(init.body), version = body.result.protocolVersion;
  await gateway.handle(mcpRequest({ jsonrpc: "2.0", method: "notifications/initialized" }, { bearer, session: id, version }));
  let next = 2;
  const raw = message => gateway.handle(mcpRequest(message, { bearer, session: id, version }));
  const rpcCall = async (method, params) => {
    const response = await raw(rpc(next++, method, params));
    return response.status === 200 ? JSON.parse(response.body) : { httpStatus: response.status };
  };
  return {
    capabilities: body.result.capabilities, rpc: rpcCall,
    async call(name, args) {
      const answer = await rpcCall("tools/call", { name, arguments: args });
      if (answer.httpStatus) return answer;
      const value = JSON.parse(answer.result.content[0].text);
      return answer.result.isError ? { error: value } : value;
    },
  };
}
export const write = (taskId, type, expectedVersion, eventId, payload) =>
  ({ schema: "ai-office.write.v1", synthetic: true, taskId, attempt: 1, eventId, expectedVersion, type, payload });
export const created = taskId => write(taskId, "task.created", 0, "c0", { title: "Fictional Test task " + taskId, assignee: "claude",
  acceptance: [{ id: "ok", check: "Check", evidence: "Inline" }], dependsOn: [] });
export const report = (taskId, suffix = "") => write(taskId, "task.reported", 3, "r3" + suffix,
  { checklist: [{ criterionId: "ok", selfReported: "pass", inlineEvidence: "rows" }], limitations: [] });

/** The room, its seats, the runtime and a gateway with the events route. */
export async function world({ gateWrap = gate => gate, checkpointWrap = checkpoint => checkpoint, eventsBackend = createMemoryEventsBackend(),
  room: given } = {}) {
  const room = given ?? await setup(driver);
  const switches = { kill: false };
  const transport = mockTransport();
  const sealingKey = randomBytes(32);
  const runtimeOf = (overrides = {}) => createOfficeMcpEventsRuntime({ enabled: true, killSwitch: () => switches.kill, tenant: TENANT, ...ROOM,
    openStore: room.openStore, checkpoint: checkpointWrap(room.checkpoint), eventsBackend, sealingKey, transport,
    resolve: async host => { if (!HOSTS[host]) throw new Error("NXDOMAIN"); return HOSTS[host]; },
    limits: { events: EVENT_LIMITS, delivery: DELIVERY_LIMITS, batchSize: 10, intervalMs: 60000 }, now: () => room.clock.value, sleep,
    ...overrides });
  const runtime = runtimeOf();
  const gate = gateWrap(room.gate, room);
  const gateway = createOfficeMcpGateway({ enabled: true, killSwitch: () => false, gate, allowedHost: HOST,
    bearerPattern: /^aot_[A-Za-z0-9_-]{43}$/, limits: GATEWAY_LIMITS, now: () => room.clock.value, sleep, events: runtime.route });
  return { room, runtime, runtimeOf, gateway, transport, eventsBackend, sealingKey, switches };
}
export const secret = () => "whsec_" + randomBytes(32).toString("base64");
export const subscribeParams = key => ({ name: "office.completion.ready", arguments: {}, delivery: { mode: "webhook", url: CALLBACK, secret: key },
  cursor: null });
export const eventPosts = transport => transport.sent.filter(entry => JSON.parse(entry.body).type !== "verification");
export async function seats(room) {
  await room.operator.init();
  const bearer = {};
  for (const seat of ["dot", "claude"]) bearer[seat] = (await room.operator.issue({ seat, ttlMs: DAY })).bearer;
  return bearer;
}
export async function claudeReports(room, bearer, taskId, suffix = "") {
  await room.gate.write(bearer.dot, created(taskId));
  await room.gate.write(bearer.claude, write(taskId, "task.acknowledged", 1, "a1" + suffix, {}));
  await room.gate.write(bearer.claude, write(taskId, "task.started", 2, "a2" + suffix, {}));
  return room.gate.write(bearer.claude, report(taskId, suffix));
}
export const deliveriesOf = async w => (await w.eventsBackend.transaction(tx => tx.list("dlv:" + ownerDigest(w.runtime.events.owner) + ":", 1000)))
  .map(row => row.value);
