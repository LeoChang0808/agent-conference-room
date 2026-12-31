// The runtime fixture owns the meeting, identity registry and operator context.
// Three fixed synthetic seats use ephemeral in-process credentials.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { PHASES, SCOPES, SEATS } from "../../cloudflare-room/src/core.mjs";
import { createSyntheticMeetingContextSource, createSyntheticMeetingService } from "../../cloudflare-room/src/office-room-meeting-service.mjs";
import { createPortableMeetingMcpHttp } from "../../cloudflare-room/src/portable-meeting-mcp-http.mjs";

export async function createRuntimeMeeting({ openStore, credentialPool }) {
  const environment = "test", officeId = "office-syn-a", roomPartition = "room-syn-a";
  const scope = { environment, officeId, roomId: roomPartition };
  const contexts = createSyntheticMeetingContextSource();
  const meeting = createSyntheticMeetingService({ ...scope, openStore, contexts, enabled: true });
  const operator = contexts.issue({ ...scope, kind: "operator" });
  const { id: roomId } = await meeting.initialize(operator, { title: "Synthetic runtime meeting",
    context: "Compare two fictional note formats.", tasks: {}, confirm: true, synthetic: true });
  await meeting.operate(operator, "open", { roomId, confirm: true });

  const selectors = new Map();
  const identities = [];
  const queryCredential = async (sql, values) => {
    const client = await credentialPool.connect();
    try { return await client.query(sql, values); }
    finally { client.release(); }
  };
  const credentialLookup = credentialPool
    ? (await import("../../cloudflare-room/src/portable-mcp-credential-pg.mjs")).createPortableMcpCredentialLookup
    : undefined;
  for (const [i, seat] of SEATS.entries()) {
    const grantId = randomUUID();
    const principal = { ...scope, kind: "agent", seat, userId: String(i + 1),
      grantId, approvedAt: Date.now(), scopes: SCOPES };
    if (credentialLookup) {
      const issuer = "https://issuer.invalid/test", resource = "https://mcp.invalid/meeting";
      const connectionId = "connection-syn-" + seat;
      const token = "syn_" + randomBytes(32).toString("hex");
      const digest = createHash("sha256").update(token).digest("hex");
      await queryCredential(`INSERT INTO office_mcp_synthetic.credentials
        (digest, binding, issued_at_ms, expires_at_ms) VALUES ($1, $2::jsonb, $3, $4)`,
      [digest, JSON.stringify({ ...principal, scopes: [...SCOPES].sort(), issuer, resource, connectionId }),
        principal.approvedAt, principal.approvedAt + 60000]);
      const resolve = credentialLookup({ enabled: true, pool: credentialPool, contexts, principal,
        issuer, resource, connectionId });
      identities.push({ selector: "Bearer " + token, grantId, seat, digest, resolve });
    } else {
      const selector = "Bearer synthetic-" + randomUUID();
      selectors.set(selector, contexts.issue(principal));
      identities.push({ selector, grantId, seat });
    }
  }
  const server = createPortableMeetingMcpHttp({ enabled: true, meeting, contexts, environment, officeId, roomPartition,
    resolveContext: credentialLookup ? async (authorization, options) => {
      for (const { resolve } of identities) {
        const context = await resolve(authorization, options);
        if (context || options.signal.aborted) return context;
      }
    } : selector => selectors.get(selector) });

  async function smoke(url, signal) {
    const clients = [];
    let revokedSeat;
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
      if (credentialLookup) {
        const [revoked] = identities;
        const storage = openStore({ ...scope, enabled: true });
        const readState = () => storage.transaction(tx => tx.get("meeting-state"));
        const before = await readState();
        assert.ok(before);
        const result = await queryCredential(
          "UPDATE office_mcp_synthetic.credentials SET revoked = true WHERE digest = $1 AND revoked IS FALSE",
          [revoked.digest]);
        assert.equal(result.rowCount, 1);
        revokedSeat = revoked.seat;
        const [stale, other] = clients;
        assert.ok(stale.transport.sessionId);
        const response = await fetch(url, { method: "POST", redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
          headers: { Authorization: revoked.selector, "Mcp-Session-Id": stale.transport.sessionId,
            "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
            params: { name: "request_access", arguments: args } }),
        });
        await response.text();
        assert.equal(response.status, 401);
        assert.ok((await other.client.listTools()).tools.some(tool => tool.name === "get_packet"));
        assert.deepEqual(await readState(), before);
      }
    } finally {
      await Promise.all(clients.map(async ({ client, transport, seat }) => {
        try {
          if (!signal.aborted && seat !== revokedSeat && transport.sessionId) await transport.terminateSession();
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
