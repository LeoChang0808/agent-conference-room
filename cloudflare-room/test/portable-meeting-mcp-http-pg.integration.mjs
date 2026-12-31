import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createSyntheticMeetingContextSource, createSyntheticMeetingService } from "../src/office-room-meeting-service.mjs";
import { createPortableMcpCredentialLookup } from "../src/portable-mcp-credential-pg.mjs";
import { createPortableMeetingMcpHttp } from "../src/portable-meeting-mcp-http.mjs";
import { createPgRoomStoragePort } from "../src/office-room-storage-pg.mjs";
import { startCluster } from "./support/pg-test-cluster.mjs";
import { exerciseMeetingHttp } from "./support/meeting-mcp-http-scenario.mjs";

async function query(pool, sql, values) {
  const client = await pool.connect();
  try { return await client.query(sql, values); }
  finally { client.release(); }
}

test("official HTTP MCP client over private PostgreSQL", async t => {
  const cluster = await startCluster();
  const pools = new Set();
  const track = pool => { pools.add(pool); return pool; };
  t.after(async () => {
    try {
      const results = await Promise.allSettled([...pools].map(async pool => pool.end()));
      const failures = results.filter(result => result.status === "rejected");
      if (failures.length) throw new AggregateError(failures.map(result => result.reason), "PostgreSQL pool cleanup failed");
    } finally { await cluster.remove(); }
  });
  const admin = track(cluster.admin());
  await query(admin, "CREATE DATABASE office_synthetic_test");
  await admin.end();
  pools.delete(admin);
  const [a, b] = [track(cluster.pool()), track(cluster.pool())];
  const schema = await readFile(new URL("../schema/office-room-storage-postgres.sql", import.meta.url), "utf8");
  for (const sql of schema.replace(/^\s*--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean)) {
    await query(a, sql);
  }
  await t.test("shared transport and meeting contract", subtest => exerciseMeetingHttp(subtest,
    scope => createPgRoomStoragePort({ ...scope, pool: scope.roomId === "room-syn-a" ? a : b }),
    async () => (await query(a, `SELECT room_id, record, value::text AS value
      FROM office_synthetic.room_records ORDER BY room_id, record`)).rows));

  await t.test("digest credential authority on the official HTTP SDK transport", async t => {
    const credentials = track(cluster.pool());
    const schema = await readFile(new URL("../schema/portable-mcp-credential-postgres.sql", import.meta.url), "utf8");
    for (const sql of schema.split(";").map(value => value.trim()).filter(Boolean)) await query(credentials, sql);

    const scope = { environment: "test", officeId: "office-syn-a", roomId: "room-syn-credential" };
    const contexts = createSyntheticMeetingContextSource();
    const operator = contexts.issue({ ...scope, kind: "operator" });
    const approvedAt = Date.parse("2030-01-01T00:00:00Z");
    let at = approvedAt;
    const meeting = createSyntheticMeetingService({ ...scope, contexts, now: () => at, enabled: true,
      openStore: scope => createPgRoomStoragePort({ ...scope, pool: a }) });
    const { id: roomId } = await meeting.initialize(operator, {
      title: "Credential fixture", context: "Synthetic meeting", tasks: {}, confirm: true, synthetic: true,
    });
    await meeting.operate(operator, "open", { roomId, confirm: true });

    async function fixture(seat, number, ttl) {
      const issuer = "https://issuer.invalid/test", resource = "https://mcp.invalid/meeting";
      const connectionId = "connection-syn-" + seat;
      const grantId = "00000000-0000-0000-0000-" + String(number).padStart(12, "0");
      const principal = { ...scope, kind: "agent", seat, grantId, userId: String(number), approvedAt, scopes: ["room:read"] };
      const token = "syn_" + randomBytes(32).toString("hex");
      const digest = createHash("sha256").update(token).digest("hex");
      await query(credentials, `INSERT INTO office_mcp_synthetic.credentials
        (digest, binding, issued_at_ms, expires_at_ms) VALUES ($1, $2::jsonb, $3, $4)`,
      [digest, JSON.stringify({ ...principal, issuer, resource, connectionId }), at, at + ttl]);
      const resolve = createPortableMcpCredentialLookup({ enabled: true, pool: credentials, contexts, principal,
        issuer, resource, connectionId, now: () => at });
      return { authorization: "Bearer " + token, digest, grantId, resolve };
    }
    const dot = await fixture("dot", 1, 60000);
    const claude = await fixture("claude", 2, 60000);
    const grok = await fixture("grok", 3, 100);
    const clients = [];
    const server = createPortableMeetingMcpHttp({
      environment: scope.environment, officeId: scope.officeId, roomPartition: scope.roomId,
      enabled: true, meeting, contexts,
      async resolveContext(authorization, options) {
        for (const { resolve } of [dot, claude, grok]) {
          const context = await resolve(authorization, options);
          if (context || options.signal.aborted) return context;
        }
      },
    });
    t.after(async () => {
      try { await Promise.all(clients.map(client => client.close())); }
      finally { await server.close(); }
    });
    const url = await server.start();

    async function connect({ authorization }) {
      const transport = new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { Authorization: authorization } },
      });
      const client = new Client({ name: "synthetic-credential-client", version: "0.1.0" });
      clients.push(client);
      await client.connect(transport);
      assert.equal(client.getServerVersion().name, "portable-synthetic-meeting");
      assert.ok(transport.sessionId);
      return { client, sessionId: transport.sessionId };
    }
    async function raw({ authorization }, sessionId, name = "get_packet") {
      const response = await fetch(url, { method: "POST", signal: AbortSignal.timeout(5000), headers: {
        Authorization: authorization, "Mcp-Session-Id": sessionId,
        "Content-Type": "application/json", Accept: "application/json, text/event-stream",
      }, body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: {
        name, arguments: { roomId },
      } }) });
      await response.text();
      return response.status;
    }
    const records = async () => (await query(a, `SELECT record, value::text AS value FROM office_synthetic.room_records
      WHERE environment = $1 AND office_id = $2 AND room_id = $3 ORDER BY record`,
    [scope.environment, scope.officeId, scope.roomId])).rows;
    const tool = (client, name) => client.callTool({ name, arguments: { roomId } });
    const data = result => {
      assert.notEqual(result.isError, true);
      return JSON.parse(result.content[0].text);
    };

    const active = await connect(dot);
    const other = await connect(claude);
    const expiring = await connect(grok);
    assert.deepEqual((await active.client.listTools()).tools.map(tool => tool.name).sort(), ["get_packet", "request_access"]);
    assert.equal(data(await tool(active.client, "request_access")).status, "pending");
    assert.equal(data(await tool(other.client, "request_access")).status, "pending");
    const pending = await records();
    assert.equal(await raw(claude, active.sessionId), 404);
    assert.equal(await raw(dot, other.sessionId), 404);
    assert.equal((await tool(active.client, "get_packet")).isError, true);
    assert.deepEqual(await records(), pending);

    for (const { grantId } of [dot, claude]) {
      await meeting.operate(operator, "approve", { roomId, grantId, confirm: true });
    }
    assert.equal(data(await tool(active.client, "get_packet")).phase, "proposal");
    at += 100;
    const beforeExpiry = await records();
    assert.equal(await raw(grok, expiring.sessionId, "request_access"), 401);
    assert.deepEqual(await records(), beforeExpiry);

    await query(credentials, "UPDATE office_mcp_synthetic.credentials SET revoked = true WHERE digest = $1", [dot.digest]);
    assert.equal(await raw(dot, active.sessionId), 401);
    assert.deepEqual(await records(), beforeExpiry);

    cluster.stop();
    try { assert.equal(await raw(claude, other.sessionId), 401); }
    finally { cluster.start(); }
    let status;
    for (let attempt = 0; attempt < 8; attempt++) {
      status = await raw(claude, other.sessionId, "request_access");
      if (status !== 401) break;
      await delay(50);
    }
    assert.equal(status, 200);
    const fresh = await connect(claude);
    assert.notEqual(fresh.sessionId, other.sessionId);
    assert.equal(data(await tool(fresh.client, "get_packet")).phase, "proposal");
    assert.equal(await raw(dot, active.sessionId), 401);

    await meeting.operate(operator, "revoke", { roomId, grantId: claude.grantId });
    const revoked = await records();
    assert.equal((await tool(fresh.client, "get_packet")).isError, true);
    assert.deepEqual(await records(), revoked);
  });
});
