import assert from "node:assert/strict";
import test from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createRoomStoragePort } from "../src/office-room-storage-port.mjs";
import { createMemoryTransactionFixture } from "../src/office-task-model.mjs";
import { createSyntheticMeetingContextSource } from "../src/office-room-meeting-service.mjs";
import { createPortableMeetingMcpHttp } from "../src/portable-meeting-mcp-http.mjs";
import { exerciseMeetingHttp } from "./support/meeting-mcp-http-scenario.mjs";

test("HTTP MCP default off never opens a listener", async () => {
  const server = createPortableMeetingMcpHttp();
  await assert.rejects(server.start(), /disabled/);
  await server.close();
});

test("official HTTP MCP client exercises auth boundaries and synthetic 9/9", async t => {
  const storage = createMemoryTransactionFixture();
  await exerciseMeetingHttp(t, scope => createRoomStoragePort({ ...scope, storage }), () => storage.snapshot());
});

test("HTTP MCP caps sessions and aborts a stalled resolver", async t => {
  const environment = "test", officeId = "office-syn-a", roomPartition = "room-syn-a";
  const contexts = createSyntheticMeetingContextSource();
  const context = contexts.issue({
    environment, officeId, roomId: roomPartition, kind: "agent", seat: "dot", scopes: ["room:read"],
    userId: "1", grantId: "00000000-0000-0000-0000-000000000001", approvedAt: 1000,
  });
  let aborted = false;
  const server = createPortableMeetingMcpHttp({ enabled: true, environment, officeId, roomPartition, contexts,
    meeting: { agent() { assert.fail("Resource tests must not enter the meeting gate"); } },
    resolveContext(value, { signal }) {
      if (value === "fixture") return context;
      return new Promise(resolve => signal.addEventListener("abort", () => { aborted = true; resolve(); }, { once: true }));
    },
  });
  const clients = [];
  t.after(async () => {
    try { await Promise.all(clients.map(client => client.close())); }
    finally { await server.close(); }
  });
  const url = await server.start();
  async function connect() {
    const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: "fixture" } } });
    const client = new Client({ name: "resource-test", version: "0.1.0" });
    clients.push(client);
    await client.connect(transport);
    return transport;
  }
  const first = await connect();
  for (let i = 1; i < 16; i++) await connect();
  await assert.rejects(connect(), error => error.status === 429);
  await first.terminateSession();
  await connect();

  const timedOut = await fetch(url, { method: "POST", headers: { Authorization: "stalled", "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }), signal: AbortSignal.timeout(6000) });
  assert.equal(timedOut.status, 408);
  assert.deepEqual(await timedOut.json(), { error: "Request denied or invalid state" });
  assert.equal(aborted, true);
});
