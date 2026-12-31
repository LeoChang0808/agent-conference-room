import assert from "node:assert/strict";
import { request } from "node:http";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { PHASES, SCOPES, SEATS } from "../../src/core.mjs";
import { createSyntheticMeetingContextSource, createSyntheticMeetingService } from "../../src/office-room-meeting-service.mjs";
import { createPortableMeetingMcpHttp } from "../../src/portable-meeting-mcp-http.mjs";

const NOW = Date.parse("2030-01-01T00:00:00Z");
const wire = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };

export async function exerciseMeetingHttp(t, openStore, snapshot) {
  const contexts = createSyntheticMeetingContextSource();
  const clients = new Set();
  const servers = [];
  t.after(async () => {
    try { await Promise.all([...clients].map(client => client.close())); }
    finally { await Promise.all(servers.map(server => server.close())); }
  });

  async function room(name) {
    const environment = "test", officeId = "office-syn-a", roomPartition = "room-syn-" + name;
    const scope = { environment, officeId, roomId: roomPartition };
    const operator = contexts.issue({ ...scope, kind: "operator" });
    const meeting = createSyntheticMeetingService({ ...scope, openStore, contexts, now: () => NOW, enabled: true });
    const { id: roomId } = await meeting.initialize(operator, { title: name, context: "Synthetic room " + name,
      tasks: {}, confirm: true, synthetic: true });
    await meeting.operate(operator, "open", { roomId, confirm: true });
    const selectors = new Map();
    const server = createPortableMeetingMcpHttp({ meeting, contexts, environment, officeId, roomPartition, enabled: true,
      resolveContext: value => {
        if (value === "unavailable") throw new Error("Private fixture diagnostic");
        return selectors.get(value);
      } });
    servers.push(server);
    const url = await server.start();
    assert.match(url, /^http:\/\/127\.0\.0\.1:[0-9]+\/mcp$/);
    function issue(seat, sequence, scopes = SCOPES, overrides = {}) {
      const grantId = "00000000-0000-0000-0000-" + String(sequence).padStart(12, "0");
      const context = contexts.issue({ ...scope, kind: "agent", seat, scopes, userId: String(sequence),
        grantId, approvedAt: NOW, ...overrides });
      const selector = `fixture-${name}-${sequence}`;
      selectors.set(selector, context);
      return { selector, grantId };
    }
    return { url, roomId, meeting, operator, selectors, issue, server };
  }

  async function connect({ url }, selector) {
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: selector } },
    });
    const client = new Client({ name: "synthetic-loopback-client", version: "0.1.0" });
    clients.add(client);
    await client.connect(transport);
    assert.equal(client.getServerVersion().name, "portable-synthetic-meeting");
    assert.ok(transport.sessionId);
    return { client, transport };
  }

  const call = (client, name, args) => client.callTool({ name, arguments: args });
  const names = async client => (await client.listTools()).tools.map(tool => tool.name).sort();
  const data = response => {
    assert.notEqual(response.isError, true, JSON.stringify(response));
    return JSON.parse(response.content[0].text);
  };
  async function deniedTool(promise) {
    const response = await promise;
    assert.equal(response.isError, true);
    assert.deepEqual(response.content, [{ type: "text", text: "Request denied or invalid state" }]);
  }

  const a = await room("a"), b = await room("b");
  const seats = [];
  for (const [index, seat] of SEATS.entries()) {
    const identity = a.issue(seat, index + 1);
    const { client, transport } = await connect(a, identity.selector);
    assert.deepEqual(await names(client), ["get_packet", "request_access", "submit"]);
    assert.equal(data(await call(client, "request_access", { roomId: a.roomId })).status, "pending");
    const before = await snapshot();
    await deniedTool(call(client, "get_packet", { roomId: a.roomId }));
    await deniedTool(call(client, "submit", { roomId: a.roomId, phase: "proposal", text: "Denied" }));
    assert.deepEqual(await snapshot(), before);
    await a.meeting.operate(a.operator, "approve", { roomId: a.roomId, grantId: identity.grantId, confirm: true });
    seats.push({ ...identity, seat, client, transport });
  }

  const other = b.issue("dot", 1, ["room:read"]);
  const linked = await connect(b, other.selector);
  assert.deepEqual(await names(linked.client), ["get_packet", "request_access"]);
  data(await call(linked.client, "request_access", { roomId: b.roomId }));
  await b.meeting.operate(b.operator, "approve", { roomId: b.roomId, grantId: other.grantId, confirm: true });
  assert.equal(data(await call(linked.client, "get_packet", { roomId: b.roomId })).context, "Synthetic room b");
  await deniedTool(call(linked.client, "get_packet", { roomId: a.roomId }));

  const raw = (url, headers = {}, payload = { jsonrpc: "2.0", id: 7, method: "tools/list" }, method = "POST") =>
    fetch(url, { method, headers: { ...wire, ...headers }, body: method === "POST" ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(5000) });
  const session = seats[0].transport.sessionId;
  const aHeaders = { Authorization: seats[0].selector, "Mcp-Session-Id": session };
  const list = { jsonrpc: "2.0", id: 9, method: "tools/list" };
  const before = await snapshot();
  for (const [url, headers, status] of [
    [a.url, { "Mcp-Session-Id": session }, 401],
    [a.url, { ...aHeaders, Authorization: "unavailable" }, 401],
    [a.url, { ...aHeaders, Authorization: seats[1].selector }, 404],
    [b.url, { ...aHeaders, Authorization: other.selector }, 404],
    [a.url, { ...aHeaders, "Mcp-Session-Id": "00000000-0000-0000-0000-000000000000" }, 404],
    [a.url, { ...aHeaders, Origin: "https://untrusted.invalid" }, 403],
    [a.url + "?x=1", aHeaders, 404],
    [a.url, { ...aHeaders, "Content-Type": "text/plain" }, 415],
    [a.url, { ...aHeaders, Authorization: a.issue("dot", 51, SCOPES, { environment: "production" }).selector }, 403],
    [a.url, { ...aHeaders, Authorization: a.issue("dot", 52, SCOPES, { roomId: "room-syn-b" }).selector }, 403],
    [a.url, { ...aHeaders, Authorization: a.issue("dot", 53, []).selector }, 403],
  ]) {
    const response = await raw(url, headers, list);
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { error: "Request denied or invalid state" });
  }
  const badHost = await new Promise((resolve, reject) => {
    const req = request(a.url, { headers: { Host: "untrusted.invalid" } }, res => { res.resume(); resolve(res.statusCode); });
    req.on("error", reject).end();
  });
  assert.equal(badHost, 403);
  assert.equal((await raw(a.url, aHeaders, list, "GET")).status, 405);
  assert.equal((await raw(a.url, aHeaders, { ...list, params: { payload: "x".repeat(65536) } })).status, 413);
  await deniedTool(call(seats[0].client, "get_packet", { roomId: a.roomId, privateInput: "Never echo this input" }));
  assert.deepEqual(await snapshot(), before);

  for (const [i, phase] of PHASES.entries()) {
    for (const { client, seat } of seats) {
      const packet = data(await call(client, "get_packet", { roomId: a.roomId }));
      assert.equal(packet.phase, phase);
      assert.deepEqual(Object.keys(packet.previousRounds), PHASES.slice(0, i));
      const submission = { roomId: a.roomId, phase, text: `Synthetic ${seat} ${phase}` };
      assert.equal(data(await call(client, "submit", submission)).accepted, true);
      await deniedTool(call(client, "submit", submission));
    }
    if (phase === "proposal") {
      const dot = seats[0];
      await a.meeting.operate(a.operator, "revoke", { roomId: a.roomId, grantId: dot.grantId });
      const revoked = await snapshot();
      await deniedTool(call(dot.client, "get_packet", { roomId: a.roomId }));
      a.selectors.delete(dot.selector);
      const unavailable = await raw(a.url, aHeaders, list);
      assert.equal(unavailable.status, 401);
      assert.deepEqual(await snapshot(), revoked);
      const replacement = a.issue("dot", 9);
      const fresh = await connect(a, replacement.selector);
      assert.notEqual(fresh.transport.sessionId, session);
      assert.equal((await raw(a.url, { ...aHeaders, Authorization: replacement.selector }, list)).status, 404);
      data(await call(fresh.client, "request_access", { roomId: a.roomId }));
      await a.meeting.operate(a.operator, "approve", { roomId: a.roomId, grantId: replacement.grantId, confirm: true });
      Object.assign(dot, replacement, fresh);
    }
  }

  const finished = await a.meeting.operate(a.operator, "status", { roomId: a.roomId });
  assert.equal(finished.phase, "awaiting_human");
  assert.deepEqual(finished.counts, { proposal: 3, review: 3, revision: 3 });
  assert.deepEqual((await b.meeting.operate(b.operator, "status", { roomId: b.roomId })).counts,
    { proposal: 0, review: 0, revision: 0 });
  const terminated = { Authorization: other.selector, "Mcp-Session-Id": linked.transport.sessionId };
  await linked.transport.terminateSession();
  assert.equal((await raw(b.url, terminated)).status, 404);
  await a.server.close();
  await a.server.close();
  await assert.rejects(fetch(a.url, { signal: AbortSignal.timeout(1000) }), TypeError);
}
