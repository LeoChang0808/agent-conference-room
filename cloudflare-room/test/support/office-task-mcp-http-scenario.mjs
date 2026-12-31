// The five synthetic office task tools over the loopback MCP binding, with the
// official SDK client. Shared by the memory and PostgreSQL runs. Fake bearers
// live only in this test process; nothing listens beyond 127.0.0.1.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SCOPES } from "../../src/core.mjs";
import { createSyntheticMeetingContextSource, createSyntheticMeetingService } from "../../src/office-room-meeting-service.mjs";
import { createPortableMeetingMcpHttp } from "../../src/portable-meeting-mcp-http.mjs";
import { createRoomTaskService } from "../../src/office-room-task-service.mjs";
import { createSeatCredentialTaskGate, createSyntheticSeatCredentialIssuer, SEAT_SCOPES }
  from "../../src/office-room-seat-credential.mjs";

const NOW = Date.parse("2030-01-01T00:00:00Z"), MINUTE = 60000, HOUR = 60 * MINUTE;
const LIMITS = { maxIdLength: 64, maxTextLength: 400, maxListItems: 8, maxRequestLength: 4000, maxPageSize: 50, maxAuditEntries: 500 };
const TOOLS = ["office_event_read", "office_inbox_ack", "office_inbox_read", "office_task_read", "office_task_write"];
const PUBLIC = "Request denied or invalid state";
const wire = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const ACCEPTANCE = [{ id: "ac-1", check: "Three synthetic fields", evidence: "Inline list" }];
const REPORT = { checklist: [{ criterionId: "ac-1", selfReported: "pass", inlineEvidence: "name, price, allergens" }], limitations: [] };

/** `openStore(scope)` for one backing store; `records()` lists room-syn-a as { record: value }. */
export async function exerciseOfficeTaskHttp(t, openStore, records) {
  const clients = new Set(), servers = [];
  t.after(async () => {
    try { await Promise.all([...clients].map(client => client.close())); }
    finally { await Promise.all(servers.map(server => server.close())); }
  });
  const clock = { value: NOW };
  const scope = { environment: "test", officeId: "office-syn-a", roomId: "room-syn-a" };
  const base = { ...scope, openStore, now: () => clock.value, enabled: true };
  const contexts = createSyntheticMeetingContextSource();
  const meeting = createSyntheticMeetingService({ ...base, contexts });
  const operator = contexts.issue({ ...scope, kind: "operator" });
  const { id: meetingId } = await meeting.initialize(operator, { title: "a", context: "Synthetic room a", tasks: {},
    confirm: true, synthetic: true });
  await meeting.operate(operator, "open", { roomId: meetingId, confirm: true });
  const setup = createRoomTaskService({ ...base, limits: LIMITS });
  for (const seat of ["dot", "claude", "grok"]) {
    await setup.putGrant({ grantRef: "grant-syn-" + seat, kind: "agent", seat, expiresAt: NOW + HOUR });
  }
  const issuer = createSyntheticSeatCredentialIssuer(base);
  const gate = createSeatCredentialTaskGate({ ...base, limits: LIMITS, requestsPerMinute: 60, cursorTtlMs: 15 * MINUTE });
  const selectors = new Map();
  const legacy = contexts.issue({ ...scope, kind: "agent", seat: "dot", scopes: SCOPES, userId: "1",
    grantId: "00000000-0000-0000-0000-000000000001", approvedAt: NOW });
  selectors.set("fixture-legacy-dot", legacy);
  const binding = officeTasks => createPortableMeetingMcpHttp({ meeting, contexts, environment: "test", officeId: "office-syn-a",
    roomPartition: "room-syn-a", enabled: true, resolveContext: value => selectors.get(value), officeTasks });
  const server = binding({ gate });
  const plain = binding(undefined);
  servers.push(server, plain);
  const url = await server.start(), plainUrl = await plain.start();

  const bearer = {}, texts = [];
  async function connect(authorization, at = url) {
    const transport = new StreamableHTTPClientTransport(new URL(at), { requestInit: { headers: { Authorization: authorization } } });
    const client = new Client({ name: "synthetic-loopback-client", version: "0.1.0" });
    clients.add(client);
    await client.connect(transport);
    return { client, transport, authorization };
  }
  const seatClient = async (seat, scopes = SEAT_SCOPES) => {
    bearer[seat] = (await issuer.issue({ seat, grantRef: "grant-syn-" + seat, scopes: [...scopes], ttlMs: HOUR })).bearer;
    return connect("Bearer " + bearer[seat]);
  };
  const names = async ({ client }) => (await client.listTools()).tools.map(tool => tool.name).sort();
  /** A protocol-level refusal (unknown tool, invalid input) arrives as an error; it carries the public text only. */
  async function call({ client }, name, args) {
    let response;
    try {
      response = await client.callTool({ name, arguments: args });
    } catch (error) {
      response = { isError: true, protocol: true, content: [{ type: "text", text: error.message }] };
    }
    texts.push(JSON.stringify(response));
    return response;
  }
  const data = response => {
    assert.notEqual(response.isError, true, JSON.stringify(response));
    return JSON.parse(response.content[0].text);
  };
  const refusal = response => {
    assert.equal(response.isError, true);
    const { text } = response.content[0];
    if (response.protocol) assert.match(text, new RegExp(PUBLIC + "$"));
    return response.protocol || text === PUBLIC ? PUBLIC : JSON.parse(text);
  };
  const write = (session, fields) => call(session, "office_task_write", { schema: "ai-office.write.v1", synthetic: true,
    attempt: 1, ...fields, payload: fields.payload ?? {} });
  const raw = (headers, payload = { jsonrpc: "2.0", id: 9, method: "tools/list" }) =>
    fetch(url, { method: "POST", headers: { ...wire, ...headers }, body: JSON.stringify(payload), signal: AbortSignal.timeout(5000) });

  // Each seat sees exactly the tools its scopes allow, and only on the binding that was given the gate.
  const dot = await seatClient("dot"), claude = await seatClient("claude");
  const grok = await seatClient("grok", ["office.task:read", "office.inbox:read"]);
  assert.equal(dot.client.getServerVersion().name, "portable-synthetic-office-tasks");
  assert.deepEqual(await names(dot), TOOLS);
  assert.deepEqual(await names(grok), ["office_event_read", "office_inbox_read", "office_task_read"]);
  const old = await connect("fixture-legacy-dot");
  assert.deepEqual(await names(old), ["get_packet", "request_access", "submit"]);
  assert.equal(refusal(await call(old, "office_task_read", { taskId: "tc" })), PUBLIC);
  for (const authorization of ["Bearer " + bearer.dot, bearer.dot]) {
    const response = await fetch(plainUrl, { method: "POST", headers: { ...wire, Authorization: authorization },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18",
        capabilities: {}, clientInfo: { name: "x", version: "0" } } }), signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 401);
  }

  // One task, create to verified, through the tools.
  const created = data(await write(dot, { taskId: "tc", eventId: "e0", expectedVersion: 0, type: "task.created",
    payload: { title: "Synthetic check", assignee: "claude", acceptance: ACCEPTANCE, dependsOn: [] } }));
  assert.deepEqual(created.event.actor, { kind: "agent", seat: "dot" });
  for (const [eventId, expectedVersion, type, payload] of [["e1", 1, "task.acknowledged", {}], ["e2", 2, "task.started", {}],
    ["e3", 3, "task.reported", REPORT]]) data(await write(claude, { taskId: "tc", eventId, expectedVersion, type, payload }));
  const before = await records();
  assert.deepEqual(refusal(await write(claude, { taskId: "tc", eventId: "self", expectedVersion: 4, type: "task.verified",
    payload: { schema: "ai-office.verification.v1", synthetic: true, reportEventId: "e3",
      checks: [{ criterionId: "ac-1", result: "pass", method: "Compare" }] } })), { code: "E_FORBIDDEN", status: 403 });
  assert.deepEqual(refusal(await write(claude, { taskId: "tc", eventId: "late", expectedVersion: 2, type: "progress.posted",
    payload: { done: "d", current: "c", nextCheckpoint: "n" } })), { code: "E_VERSION_CONFLICT", status: 409, currentVersion: 4 });
  assert.deepEqual(refusal(await call(grok, "office_task_read", { taskId: "tc" })), { code: "E_FORBIDDEN", status: 403 });
  // Credential material in tool input is refused before storage, with only the fixed code.
  const digestOf = value => createHash("sha256").update(value).digest("hex");
  const [{ ackCursor: ownCursor }] = data(await call(claude, "office_inbox_read", { cursor: null, limit: 1 })).items;
  const afterRead = await records();
  for (const canary of [bearer.dot, bearer.claude.slice(9), digestOf(bearer.grok).toUpperCase(), "grant-syn-claude", ownCursor,
    afterRead["inbox:claude:1"].ack]) {
    assert.deepEqual(refusal(await write(claude, { taskId: "tc", eventId: "c", expectedVersion: 4, type: "progress.posted",
      payload: { done: "d", current: "Synthetic " + canary, nextCheckpoint: "n" } })), { code: "E_CREDENTIAL_CONTENT", status: 400 });
    // Prefix with an alphanumeric ID character: random bearer bodies may begin with - or _.
    // A schema rejection would be safe but would not exercise the credential-content gate.
    assert.deepEqual(refusal(await call(dot, "office_task_read", { taskId: "probe-" + canary.replace(/[^A-Za-z0-9._-]/g, "") })),
      { code: "E_CREDENTIAL_CONTENT", status: 400 });
  }
  assert.deepEqual(await records(), afterRead);
  // Tool input cannot choose a room, seat or grant; the SDK refuses unknown fields with the public text only.
  for (const extra of [{ roomId: "room-syn-b" }, { seat: "dot" }, { grantRef: "grant-syn-dot" }]) {
    assert.equal(refusal(await call(claude, "office_task_read", { taskId: "tc", ...extra })), PUBLIC);
  }
  const after = await records();
  assert.equal(after.seq, before.seq);
  data(await write(dot, { taskId: "tc", eventId: "e4", expectedVersion: 4, type: "task.verified",
    payload: { schema: "ai-office.verification.v1", synthetic: true, reportEventId: "e3",
      checks: [{ criterionId: "ac-1", result: "pass", method: "Compare" }] } }));
  assert.deepEqual(data(await call(dot, "office_event_read", { taskId: "tc", attempt: 1, eventId: "e3" })).actor,
    { kind: "agent", seat: "claude" });

  // Inbox with gate-issued cursors only; an expired one is refused and a fresh read resumes from the last ACK.
  const page = data(await call(claude, "office_inbox_read", { cursor: null, limit: 1 }));
  assert.match(page.nextCursor, /^syn-cur_/);
  assert.equal(data(await call(claude, "office_inbox_ack", { ackCursor: page.items[0].ackCursor })).pending, 1);
  assert.equal(data(await call(claude, "office_inbox_ack", { ackCursor: page.items[0].ackCursor })).advanced, false);
  const next = data(await call(claude, "office_inbox_read", { cursor: page.nextCursor, limit: 5 }));
  clock.value = NOW + 15 * MINUTE;
  assert.deepEqual(refusal(await call(claude, "office_inbox_ack", { ackCursor: next.items[0].ackCursor })),
    { code: "E_CURSOR_EXPIRED", status: 409 });
  const fresh = data(await call(claude, "office_inbox_read", { cursor: null, limit: 5 }));
  assert.deepEqual(fresh.items.map(item => item.eventRef.eventId), next.items.map(item => item.eventRef.eventId));
  assert.equal(data(await call(claude, "office_inbox_ack", { ackCursor: fresh.items[0].ackCursor })).pending, 0);

  // Rotation: the old session's credential is refused on its next request; the new one needs a new session.
  const session = claude.transport.sessionId;
  const rotated = "Bearer " + (await issuer.issue({ seat: "claude", grantRef: "grant-syn-claude", scopes: [...SEAT_SCOPES], ttlMs: HOUR })).bearer;
  assert.equal((await raw({ Authorization: claude.authorization, "Mcp-Session-Id": session })).status, 401);
  assert.equal((await raw({ Authorization: rotated, "Mcp-Session-Id": session })).status, 404);
  const renewed = await connect(rotated);
  assert.equal(data(await call(renewed, "office_task_read", { taskId: "tc" })).state, "verified");
  // A revoked grant closes the seat's sessions too.
  await setup.revokeGrant({ grantRef: "grant-syn-grok" });
  assert.equal((await raw({ Authorization: grok.authorization, "Mcp-Session-Id": grok.transport.sessionId })).status, 401);

  // Nothing secret or internal reached any client.
  const out = texts.join("\n"), stored = await records();
  const digests = Object.keys(stored).filter(key => key.startsWith("seat-credential:")).map(key => key.slice(16));
  // The refusals above carried canaries in; no response carried any back.
  for (const secret of [...Object.values(bearer), rotated.slice(7), ...digests, "grant-syn-", "syn-seat_"]) {
    assert.ok(!out.toLowerCase().includes(secret.toLowerCase()), secret);
  }
  assert.doesNotMatch(out, /(?:ack|page)_[0-9a-f]{8}-/);
}
