import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { PHASES, SCOPES, SEATS } from "../src/core.mjs";
import { createSyntheticMeetingContextSource, createSyntheticMeetingService } from "../src/office-room-meeting-service.mjs";
import { createRoomStoragePort } from "../src/office-room-storage-port.mjs";
import { createMemoryTransactionFixture } from "../src/office-task-model.mjs";
import { createPortableMeetingMcp } from "../src/portable-meeting-mcp.mjs";

const NOW = Date.parse("2030-01-01T00:00:00Z");
const identity = (scope, seat, i, scopes = SCOPES) => ({ ...scope, kind: "agent", seat, scopes,
  userId: String(i + 1), approvedAt: NOW, grantId: "00000000-0000-0000-0000-" + String(i + 1).padStart(12, "0") });

function fixture() {
  const storage = createMemoryTransactionFixture(), contexts = createSyntheticMeetingContextSource();
  async function room(name) {
    const scope = { environment: "test", officeId: "office-syn-a", roomId: "room-syn-" + name };
    const meeting = createSyntheticMeetingService({ ...scope, contexts, enabled: true, now: () => NOW,
      openStore: opts => createRoomStoragePort({ ...opts, storage }) });
    const operator = contexts.issue({ ...scope, kind: "operator" });
    const { id: roomId } = await meeting.initialize(operator, { title: name, context: "Synthetic " + name,
      tasks: {}, confirm: true, synthetic: true });
    await meeting.operate(operator, "open", { roomId, confirm: true });
    return { roomId, scope, operator, meeting };
  }
  async function connect(t, room, context, resolver = contexts) {
    const server = createPortableMeetingMcp({ ...room.scope, roomPartition: room.scope.roomId,
      meeting: room.meeting, context, contexts: resolver });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-meeting-client", version: "0.1.0" });
    t.after(async () => { try { await client.close(); } finally { await server.close(); } });
    await server.connect(serverSide);
    await client.connect(clientSide);
    assert.equal(client.getServerVersion().name, "portable-synthetic-meeting");
    return client;
  }
  return { room, connect, contexts, snapshot: () => storage.snapshot() };
}

const call = (client, name, args) => client.callTool({ name, arguments: args });
const tools = async client => (await client.listTools()).tools.map(tool => tool.name).sort();
function result(response) {
  assert.notEqual(response.isError, true, JSON.stringify(response));
  return JSON.parse(response.content[0].text);
}
async function rejectTool(promise, message) {
  const response = await promise.catch(error => {
    if (typeof error?.code !== "number") throw error;
    return { isError: true, content: [{ text: error.message }] };
  });
  assert.equal(response.isError, true, JSON.stringify(response));
  if (message) assert.match(response.content[0].text, message);
}

test("initialized MCP exposes only scoped tools and rejects malformed arguments", async t => {
  const w = fixture(), room = await w.room("a");
  const principal = identity(room.scope, "dot", 0, ["room:read"]);
  const context = w.contexts.issue(principal);
  let active = true;
  const read = await w.connect(t, room, context, { resolve: value => active ? w.contexts.resolve(value) : undefined });
  const write = await w.connect(t, room, w.contexts.issue({ ...principal, scopes: ["room:submit"] }));
  assert.deepEqual(await tools(read), ["get_packet", "request_access"]);
  assert.deepEqual(await tools(write), ["submit"]);
  const listed = (await read.listTools()).tools;
  assert.ok(listed.every(tool => tool.inputSchema.required.includes("roomId")));
  for (const wrong of [{ ...principal, environment: "production" }, { ...principal, roomId: "room-syn-b" }, { ...principal, scopes: [] }]) {
    assert.deepEqual(await tools(await w.connect(t, room, w.contexts.issue(wrong))), []);
  }
  assert.deepEqual(await tools(await w.connect(t, room, room.operator)), []);
  const before = w.snapshot();
  for (const args of [{}, { roomId: "synthetic-v1" }, { roomId: room.roomId, principal }, { roomId: room.roomId, grantId: principal.grantId }]) {
    await rejectTool(call(read, "request_access", args));
  }
  await rejectTool(call(read, "submit", { roomId: room.roomId, phase: "proposal", text: "Blocked" }));
  await rejectTool(call(write, "get_packet", { roomId: room.roomId }));
  await rejectTool(call(read, "approve", { roomId: room.roomId }));
  active = false;
  await rejectTool(call(read, "request_access", { roomId: room.roomId }), /Request denied/);
  assert.deepEqual(w.snapshot(), before);
});

test("MCP approval, isolated rooms, nine submissions and immediate revoke", async t => {
  const w = fixture(), a = await w.room("a"), b = await w.room("b");
  const args = { roomId: a.roomId };
  const seats = [];
  for (const [i, seat] of SEATS.entries()) {
    const principal = identity(a.scope, seat, i);
    const client = await w.connect(t, a, w.contexts.issue(principal));
    assert.deepEqual(await tools(client), ["get_packet", "request_access", "submit"]);
    const pending = result(await call(client, "request_access", args));
    assert.equal(pending.status, "pending");
    const before = w.snapshot();
    await rejectTool(call(client, "get_packet", args), /not operator-approved/);
    await rejectTool(call(client, "submit", { ...args, phase: "proposal", text: "Denied" }), /not operator-approved/);
    await rejectTool(call(client, "get_packet", { roomId: b.roomId }), /wrong room/);
    assert.deepEqual(w.snapshot(), before);
    await a.meeting.operate(a.operator, "approve", { ...args, grantId: pending.session, confirm: true });
    seats.push({ client, seat, grantId: pending.session });
  }
  const other = await w.connect(t, b, w.contexts.issue(identity(b.scope, "dot", 0)));
  const pending = result(await call(other, "request_access", { roomId: b.roomId }));
  await rejectTool(call(other, "get_packet", { roomId: b.roomId }), /not operator-approved/);
  await b.meeting.operate(b.operator, "approve", { roomId: b.roomId, grantId: pending.session, confirm: true });
  assert.equal(result(await call(other, "get_packet", { roomId: b.roomId })).context, "Synthetic b");
  await rejectTool(call(other, "get_packet", args), /wrong room/);

  for (const [i, phase] of PHASES.entries()) {
    for (const { client, seat } of seats) {
      const packet = result(await call(client, "get_packet", args));
      assert.equal(packet.phase, phase);
      assert.equal(packet.seat, seat);
      assert.deepEqual(Object.keys(packet.previousRounds), PHASES.slice(0, i));
      const input = { ...args, phase, text: "Synthetic " + phase + " " + seat };
      assert.equal(result(await call(client, "submit", input)).accepted, true);
      await rejectTool(call(client, "submit", input));
    }
    if (phase === "proposal") {
      const dot = seats[0], replacement = identity(a.scope, "dot", 9);
      await a.meeting.operate(a.operator, "revoke", { ...args, grantId: dot.grantId });
      const before = w.snapshot();
      await rejectTool(call(dot.client, "get_packet", args), /revoked/);
      await rejectTool(call(dot.client, "submit", { ...args, phase: "review", text: "Denied" }), /revoked/);
      assert.deepEqual(w.snapshot(), before);
      dot.client = await w.connect(t, a, w.contexts.issue(replacement));
      result(await call(dot.client, "request_access", args));
      await a.meeting.operate(a.operator, "approve", { ...args, grantId: replacement.grantId, confirm: true });
    }
  }
  const status = await a.meeting.operate(a.operator, "status", args);
  assert.equal(status.phase, "awaiting_human");
  assert.deepEqual(status.counts, { proposal: 3, review: 3, revision: 3 });
  assert.deepEqual((await b.meeting.operate(b.operator, "status", { roomId: b.roomId })).counts,
    { proposal: 0, review: 0, revision: 0 });
});
