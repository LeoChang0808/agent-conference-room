import test from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import assert from "node:assert/strict";
import { driver, HOST, LATEST } from "./contracts/mcp-events-integration-world.mjs";
import { ROOM, setup } from "./contracts/room-seat-authority-cases.mjs";
import { createRoomMeetingThreads } from "../src/office-room-meeting-thread.mjs";
import { createOfficeMcpGateway } from "../src/office-mcp-gateway.mjs";
import { createConnectorEdge, createMemoryPairingStore } from "../src/office-connector-edge.mjs";
import { duetTransport } from "../src/office-duet-sdk.mjs";
import { BEARER_PATTERN, EDGE_GATEWAY_LIMITS, EDGE_OAUTH_LIMITS, startConnectorEdge } from "../../ops/connector-edge/edge.mjs";
import { createRelayHandler } from "../../ops/connector-edge/https-relay.mjs";
import worker from "../../ops/connector-ingress-worker/worker.mjs";

const requestId = "77777777-7777-4777-8777-777777777777";
const init = { id: 1, method: "initialize", params: { protocolVersion: LATEST, capabilities: {},
  clientInfo: { name: "fictional", version: "1" } } };
const call = (name, args) => ({ id: 3, method: "tools/call", params: { name, arguments: args } });
const read = call("office_meeting_read", { requestId });
const write = call("office_meeting_contribute", { requestId, phase: "proposal",
  content: { text: "fictional proposal", evidence: "fixture", uncertainty: "unverified" } });
const value = reply => JSON.parse(reply.rpc.result.content[0].text);

async function fixture(t, limit = 60) {
  const room = await setup(driver);
  t.after(() => room.cleanup());
  await room.operator.init();
  const tokens = {};
  for (const seat of ["dot", "claude", "grok"]) tokens[seat] = (await room.operator.issue({ seat, ttlMs: 3600000 })).bearer;
  const now = () => room.clock.value, killSwitch = () => false, sleep = () => new Promise(() => {});
  // Sequential calls in this fixture, with commit only on successful Core transaction.
  let data = new Map();
  const threads = createRoomMeetingThreads({ ...ROOM, now, enabled: true, runInRoom: async work => {
    const copy = structuredClone(data);
    const result = await work({ get: async key => copy.get(key), put: async (key, v) => copy.set(key, v),
      requestOpen: async id => id === requestId, inspect: room.gate.inspect,
      authority: async () => ({ generation: 4, epochs: { dot: 1, claude: 1, grok: 1 } }) });
    data = copy;
    return result;
  } });
  await threads.open(tokens.dot, { requestId, agenda: "Fictional test" });
  const gate = { ...room.gate, meetingRead: threads.read, meetingOpen: threads.open,
    meetingContribute: threads.contribute, meetingDecide: threads.decide };
  const gateway = createOfficeMcpGateway({ enabled: true, allowedHost: HOST, killSwitch, now, sleep, gate,
    bearerPattern: BEARER_PATTERN, limits: { ...EDGE_GATEWAY_LIMITS, requestsPerMinute: limit }, meetingTools: true, duetTransport });
  const edge = createConnectorEdge({ enabled: true, publicHost: HOST, gateway, now, sleep, killSwitch,
    oauth: { enabled: true, clientId: "fixture-duet-client", limits: EDGE_OAUTH_LIMITS,
      inspect: gate.inspect, pairings: createMemoryPairingStore(null) } });
  const relay = createRelayHandler({ publicHost: HOST, oauth: true, killSwitch,
    forward: r => edge.handle({ ...r, headers: { ...r.headers, host: HOST } }) });
  const env = { INGRESS_ENABLED: "true", INGRESS_PUBLIC_HOST: HOST, INGRESS_OAUTH: "true",
    EDGE: { fetch: async req => {
      const a = await relay.handle({ method: req.method, path: new URL(req.url).pathname,
        rawHeaders: Object.entries({ ...Object.fromEntries(req.headers), host: HOST }).flat(),
        body: Buffer.from(await req.arrayBuffer()) });
      return new Response(a.body ?? null, { status: a.status, headers: a.headers });
    } } };
  async function fetchMcp(input, options) {
    const request = new Request(input, options);
    if (request.method !== "POST") return worker.fetch(request, env);
    const body = await request.text();
    request.headers.set("content-length", String(Buffer.byteLength(body)));
    return worker.fetch(new Request(request.url, { method: request.method, headers: request.headers, body }), env);
  }
  async function send(message, extra = {}, withVersion = true) {
    const body = JSON.stringify({ jsonrpc: "2.0", ...message });
    const response = await fetchMcp("https://" + HOST + "/mcp", { method: "POST", body,
      headers: { accept: "application/json, text/event-stream", "content-type": "application/json",
        "content-length": String(Buffer.byteLength(body)), authorization: "Bearer " + tokens.claude,
        ...(!withVersion || message.method === "initialize" ? {} : { "mcp-protocol-version": LATEST }), ...extra } });
    const text = await response.text();
    assert.ok(!Object.values(tokens).some(token => text.includes(token)));
    const sse = response.headers.get("content-type")?.startsWith("text/event-stream");
    const rpc = text && JSON.parse(sse ? text.split("\n").find(line => line.startsWith("data: ")).slice(6) : text);
    return { status: response.status, headers: response.headers, sse, rpc };
  }
  return { room, tokens, threads, send, gate, fetchMcp };
}

test("Duet SDK: Worker, relay, OAuth Edge and real fictional seat gate through independent Core readback", async t => {
  const { send: request, threads, tokens } = await fixture(t);
  const send = message => request(message, {}, false);
  for (let i = 0; i < 4; i++) {
    const result = await send(init);
    assert.equal(result.sse, true);
    assert.equal(result.headers.has("mcp-session-id"), false);
    assert.equal(result.rpc.result.protocolVersion, LATEST);
  }
  const ready = await send({ method: "notifications/initialized" });
  assert.deepEqual([ready.status, ready.rpc], [202, ""]);
  const names = (await send({ id: 2, method: "tools/list" })).rpc.result.tools.map(tool => tool.name);
  assert.ok(names.includes("office_meeting_contribute") && !names.includes("office_meeting_open"));
  assert.equal(value(await send(read)).version, 1);
  assert.equal(value(await send(write)).replayed, false);
  assert.equal(value(await send(write)).replayed, true);
  const independent = await threads.read(tokens.dot, { requestId });
  assert.deepEqual([independent.version, independent.submitted, independent.contributions], [2, ["claude"], {}]);
  assert.equal(value(await send(read)).version, 2);
});

test("Duet SDK: closed entry, wrong identity, revoked/expired, unknown tools, bad version, hostile input", async t => {
  await assert.rejects(startConnectorEdge({ enabled: true }, { duetTransport }), { reason: "duet_transport" });
  const { send, tokens, room, threads } = await fixture(t);
  const anonymous = await send(init, { authorization: "" });
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.headers.get("www-authenticate"), /resource_metadata/);
  assert.equal((await send(read, { "mcp-protocol-version": "invalid" })).status, 400);
  assert.equal((await send(read, { "mcp-session-id": "foreign" })).status, 400);
  assert.equal((await send(write, { authorization: "Bearer " + tokens.grok })).status, 400);
  assert.equal((await send(write, { origin: "https://evil.invalid" }, false)).status, 403);
  assert.equal((await send(write, { host: "evil.invalid" }, false)).status, 421);
  assert.equal((await send(read, { "mcp-protocol-version": "" })).status, 400);
  assert.equal((await send(read, { "mcp-protocol-version": "2026-07-28" })).status, 400);
  for (const name of ["unknown", "office_meeting_open", "constructor"]) {
    assert.equal((await send(call(name, {}))).rpc.error.code, -32602);
  }
  assert.equal((await send(call("office_meeting_contribute", { ...write.params.arguments, seat: "dot" }))).rpc.result.isError, true);
  assert.equal((await send(call("office_meeting_contribute", { ...write.params.arguments, content: { text: "bad" } }))).rpc.result.isError, true);
  assert.equal((await threads.read(tokens.dot, { requestId })).version, 1);
  await room.operator.revoke({ seat: "claude" });
  assert.equal((await send(write, {}, false)).status, 401);
  tokens.claude = (await room.operator.issue({ seat: "claude", ttlMs: 3600000 })).bearer;
  room.clock.value += 3600000;
  assert.equal((await send(read)).status, 401);
});

test("Duet SDK: init consumes per-credential budget and other seats retain JSON sessions", async t => {
  const { send, tokens } = await fixture(t, 3);
  for (let i = 0; i < 3; i++) assert.equal((await send(init)).status, 200);
  assert.equal((await send(read, {}, false)).status, 429);
  const legacy = await send(init, { authorization: "Bearer " + tokens.grok });
  assert.equal(legacy.sse, false);
  assert.ok(legacy.headers.has("mcp-session-id"));
});

test("Duet SDK: scope loss and an uncertain write preserve Core boundaries without automatic retry", async t => {
  const { gate, send } = await fixture(t);
  const inspect = gate.inspect;
  gate.inspect = async bearer => ({ ...await inspect(bearer), scopes: ["office.task:read"] });
  assert.equal((await send(write)).rpc.error.code, -32602);
  assert.equal(value(await send(read)).version, 1);
  gate.inspect = inspect;
  let attempts = 0;
  gate.meetingContribute = async () => {
    attempts++;
    throw Object.assign(new Error("fictional private detail"), { code: "E_GATE_TIMEOUT" });
  };
  const lost = await send(write);
  assert.deepEqual([lost.status, lost.rpc, attempts], [504, { error: "Outcome unknown" }, 1]);
  assert.equal((await send({ ...init, params: { ...init.params, protocolVersion: "unsupported" } })).status, 400);
});

test("locked SDK client negotiates the three approved Streamable HTTP revisions and reads via legacy SSE", async t => {
  const { fetchMcp, tokens, threads } = await fixture(t);
  for (const version of ["2025-03-26", "2025-06-18", "2025-11-25"]) {
    const initialize = [];
    const client = new Client({ name: "fictional-sdk", version: "1" }, {
      versionNegotiation: { mode: "legacy" }, supportedProtocolVersions: [version],
    });
    const transport = new StreamableHTTPClientTransport(new URL("https://" + HOST + "/mcp"), {
      requestInit: { headers: { authorization: "Bearer " + tokens.claude } },
      fetch: async (input, options) => {
        const req = new Request(input, options);
        const message = req.method === "POST" ? await req.clone().json() : null;
        const answer = await fetchMcp(req);
        if (message?.method === "initialize") {
          initialize.push(message.params.protocolVersion);
          assert.match(answer.headers.get("content-type"), /text\/event-stream/);
          assert.equal(answer.headers.has("mcp-session-id"), false);
        }
        return answer;
      },
    });
    try {
      await client.connect(transport);
      assert.deepEqual(initialize, [version]);
      const { tools } = await client.listTools();
      assert.ok(tools.find(tool => tool.name === "office_meeting_read")?.inputSchema.required.includes("requestId"));
      const reply = await client.callTool(read.params);
      assert.equal(JSON.parse(reply.content[0].text).version, version === "2025-03-26" ? 1 : 2);
      const contribution = await client.callTool(write.params);
      assert.equal(JSON.parse(contribution.content[0].text).replayed, version !== "2025-03-26");
    } finally {
      await client.close();
    }
  }
  assert.equal((await threads.read(tokens.dot, { requestId })).version, 2);
});
