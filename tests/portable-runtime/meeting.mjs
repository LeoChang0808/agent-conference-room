// The runtime fixture owns the meeting, identity registry and operator context.
// It issues selectors only for the three fixed synthetic seats, in process.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { PHASES, SCOPES, SEATS } from "../../cloudflare-room/src/core.mjs";
import { createSyntheticMeetingContextSource, createSyntheticMeetingService } from "../../cloudflare-room/src/office-room-meeting-service.mjs";
import { createPortableMeetingMcpHttp } from "../../cloudflare-room/src/portable-meeting-mcp-http.mjs";

export async function createRuntimeMeeting({ openStore }) {
  const environment = "test", officeId = "office-syn-a", roomPartition = "room-syn-a";
  const scope = { environment, officeId, roomId: roomPartition };
  const contexts = createSyntheticMeetingContextSource();
  const meeting = createSyntheticMeetingService({ ...scope, openStore, contexts, enabled: true });
  const operator = contexts.issue({ ...scope, kind: "operator" });
  const { id: roomId } = await meeting.initialize(operator, { title: "Synthetic runtime meeting",
    context: "Compare two fictional note formats.", tasks: {}, confirm: true, synthetic: true });
  await meeting.operate(operator, "open", { roomId, confirm: true });

  const selectors = new Map();
  const identities = SEATS.map((seat, i) => {
    const selector = "Bearer synthetic-" + randomUUID();
    const grantId = randomUUID();
    selectors.set(selector, contexts.issue({ ...scope, kind: "agent", seat, userId: String(i + 1),
      grantId, approvedAt: Date.now(), scopes: SCOPES }));
    return { selector, grantId, seat };
  });
  const server = createPortableMeetingMcpHttp({ enabled: true, meeting, contexts, environment, officeId, roomPartition,
    resolveContext: selector => selectors.get(selector) });

  async function smoke(url, signal) {
    const clients = [];
    const args = { roomId };
    const call = (client, name, input) => {
      signal.throwIfAborted();
      return client.callTool({ name, arguments: input }, undefined, { signal, timeout: 5000 });
    };
    const data = output => {
      assert.notEqual(output.isError, true);
      return JSON.parse(output.content[0].text);
    };
    try {
      for (const { selector, grantId, seat } of identities) {
        signal.throwIfAborted();
        const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: {
          headers: { Authorization: selector },
          signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        } });
        const client = new Client({ name: "synthetic-runtime-smoke", version: "0.1.0" });
        clients.push({ client, transport, seat });
        await client.connect(transport);
        assert.equal(client.getServerVersion()?.name, "portable-synthetic-meeting");
        assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(), ["get_packet", "request_access", "submit"]);
        assert.deepEqual(data(await call(client, "request_access", args)), { session: grantId, seat, status: "pending" });
        assert.equal((await call(client, "get_packet", args)).isError, true);
        // Only a registry grant issued above can be approved by this smoke program.
        await meeting.operate(operator, "approve", { roomId, grantId, confirm: true });
      }
      for (const [index, phase] of PHASES.entries()) {
        for (const { client, seat } of clients) {
          const packet = data(await call(client, "get_packet", args));
          assert.equal(packet.seat, seat);
          assert.equal(packet.phase, phase);
          assert.deepEqual(Object.keys(packet.previousRounds), PHASES.slice(0, index));
          const receipt = data(await call(client, "submit", { ...args, phase, text: `Synthetic ${seat} ${phase}` }));
          assert.equal(receipt.accepted, true);
          assert.equal(receipt.seat, seat);
        }
      }
      const status = await meeting.operate(operator, "status", args);
      assert.equal(status.phase, "awaiting_human");
      assert.deepEqual(status.counts, { proposal: 3, review: 3, revision: 3 });
    } finally {
      await Promise.all(clients.map(async ({ client, transport }) => {
        try {
          if (!signal.aborted && transport.sessionId) await transport.terminateSession();
        } finally { await client.close(); }
      }));
    }
  }

  // The caller may build a read-only preview without receiving the operator context.
  const previewSnapshot = async options => {
    const { createPortableOfficeSnapshot } = await import("../../cloudflare-room/src/portable-office-preview.mjs");
    return createPortableOfficeSnapshot({ ...options, scope, meeting, meetingContext: operator, meetingId: roomId, enabled: true });
  };
  return Object.freeze({ start: server.start, close: server.close, smoke, previewSnapshot });
}
