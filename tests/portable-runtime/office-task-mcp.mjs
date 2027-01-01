// Opt-in synthetic smoke for the five seat task tools (S3), test only. It runs
// only when run.mjs is given exactly `--synthetic --smoke --office-task-mcp`;
// no other mode imports this file, so the ordinary runtime gains no schema,
// tool, listener or record from it.
//
// Everything stays in one disposable synthetic room of the runtime's private
// PostgreSQL (room-syn-c, which the background worker's registry does not
// list). Three seats each get their own agent grant and their own fake random
// credential from the test-only fixture issuer; nothing is shared with the
// runtime's other rooms and no operator grant is created. The tools are served
// by the existing loopback MCP binding (its own 127.0.0.1 instance, ephemeral
// port, path /mcp) with the explicit officeTasks option, and called through the
// official SDK client.
//
// Midway the same PostgreSQL instance is stopped immediately and started
// again, and every server-side object is rebuilt: pools, gate, issuer,
// meeting service, listener and client sessions. This is a crash restart of
// the same data directory, not a restore from backup.
//
// Nothing here logs. Bearers stay in this process's memory; the room stores
// only their digests. Responses are checked never to carry a bearer, digest,
// grant name or task-model cursor.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SCOPES } from "../../cloudflare-room/src/core.mjs";
import { createSyntheticMeetingContextSource, createSyntheticMeetingService }
  from "../../cloudflare-room/src/office-room-meeting-service.mjs";
import { createRoomOutboxDispatcher, createSyntheticRecipientSink } from "../../cloudflare-room/src/office-room-outbox.mjs";
import { createDotExecutionGate, createDotReportRecovery } from "../../cloudflare-room/src/office-room-recovery.mjs";
import { createSeatCredentialTaskGate, createSyntheticSeatCredentialIssuer, SEAT_SCOPES }
  from "../../cloudflare-room/src/office-room-seat-credential.mjs";
import { createPgRoomStoragePort } from "../../cloudflare-room/src/office-room-storage-pg.mjs";
import { createRoomTaskService } from "../../cloudflare-room/src/office-room-task-service.mjs";
import { createPortableMeetingMcpHttp } from "../../cloudflare-room/src/portable-meeting-mcp-http.mjs";

export const OFFICE_TASK_SCOPE = Object.freeze({ environment: "test", officeId: "office-syn-a", roomId: "room-syn-c" });
const MINUTE = 60000;
// Fixture values for this smoke, within the approved synthetic bounds; not a production policy.
const LIMITS = Object.freeze({ maxIdLength: 64, maxTextLength: 400, maxListItems: 8, maxRequestLength: 4000, maxPageSize: 50,
  maxAuditEntries: 500 });
const PUSH = Object.freeze({ batchSize: 20, maxAttempts: 3, leaseMs: 5000, deliveryTtlMs: 600000 });
const RATE = 60, CURSOR_TTL = 10 * MINUTE, CREDENTIAL_TTL = 20 * MINUTE, GRANT_TTL = 30 * MINUTE;
const SEATS = ["dot", "claude", "grok"];
const grantOf = seat => "grant-syn-c-" + seat;
const TOOLS = ["office_event_read", "office_inbox_ack", "office_inbox_read", "office_task_read", "office_task_write"];
const READ_ONLY = ["office.task:read", "office.inbox:read"];
const MEETING_TOOLS = ["get_packet", "request_access", "submit"];
const PUBLIC = "Request denied or invalid state";
const WIRE = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const ACCEPTANCE = [{ id: "ac-1", check: "Three synthetic fields", evidence: "Inline list" }];
const REPORT = { checklist: [{ criterionId: "ac-1", selfReported: "pass", inlineEvidence: "name, price, allergens" }],
  limitations: [] };
const VERIFY = { schema: "ai-office.verification.v1", synthetic: true, reportEventId: "e3",
  checks: [{ criterionId: "ac-1", result: "pass", method: "Compare inline fields" }] };
const FORBIDDEN = { code: "E_FORBIDDEN", status: 403 };
const CURSOR_REJECTED = { code: "E_CURSOR_REJECTED", status: 403 };
// Keys that a refused request may still touch: audit entries, the seat rate window, cursor slots.
// Credential records are left out too, so a fixture rotation does not hide a change elsewhere.
const SIDE = /^(?:audit|seat-rate:|seat-cursor:|seat-credential)/;
const LEADS = { claude: "tc", grok: "tg" };

const keys = (records, prefix) => Object.keys(records).filter(key => key.startsWith(prefix)).sort();
const stream = records => Object.fromEntries(Object.entries(records).filter(([key]) => !SIDE.test(key)));

/** Contiguous seq, one idempotency record per event, versions that only grow per task. */
function assertStream(records, count) {
  assert.equal(records.seq, count);
  assert.equal(keys(records, "event:").length, count);
  assert.equal(keys(records, "idem:").length, count);
  const versions = {};
  for (let seq = 1; seq <= count; seq++) {
    const event = records["event:" + seq];
    assert.equal(event.seq, seq);
    assert.equal(event.version, (versions[event.taskId] ?? 0) + 1);
    versions[event.taskId] = event.version;
  }
}

/**
 * `openPool(max)` returns a new pg-shaped pool on the runtime's disposable
 * database; this smoke ends every pool it opened. `restartPostgres()` stops
 * that same instance immediately and starts it again.
 */
export async function smokeOfficeTaskMcp({ openPool, restartPostgres, signal }) {
  if (typeof openPool !== "function" || typeof restartPostgres !== "function" || !(signal instanceof AbortSignal)) {
    throw new TypeError("A pool opener, a restart of the same instance and an abort signal are required");
  }
  const scope = OFFICE_TASK_SCOPE;
  const pools = new Set(), servers = new Set(), clients = new Set(), texts = [];
  const bearers = new Set();
  let poolA, poolB;
  const openPools = () => {
    [poolA, poolB] = [openPool(3), openPool(3)];
    pools.add(poolA); pools.add(poolB);
  };
  async function endPools() {
    const ending = [...pools];
    pools.clear();
    const results = await Promise.allSettled(ending.map(pool => pool.end()));
    if (results.some(result => result.status === "rejected")) throw new Error("Pool cleanup failed");
  }
  async function closeServers() {
    const closing = [...clients].map(client => client.close().catch(() => {}));
    clients.clear();
    await Promise.all(closing);
    const listeners = [...servers];
    servers.clear();
    await Promise.all(listeners.map(server => server.close()));
  }
  async function query(sql, values) {
    const client = await poolA.connect();
    try { return await client.query(sql, values); }
    finally { client.release(); }
  }
  async function records() {
    const { rows } = await query(`SELECT record, value::text AS value FROM office_synthetic.room_records
      WHERE environment = $1 AND office_id = $2 AND room_id = $3`, [scope.environment, scope.officeId, scope.roomId]);
    // Some records are kept in the storage port's room-record envelope; compare their values.
    return Object.fromEntries(rows.map(row => {
      const value = JSON.parse(row.value);
      return [row.record, value?.schema === "ai-office.room-record.v2" && value.record === row.record ? value.value : value];
    }));
  }

  /** One server generation: every object a restarted server would build again. */
  async function build({ initialize }) {
    openPools();
    const base = via => ({ ...scope, openStore: s => createPgRoomStoragePort({ ...s, pool: via ? poolB : poolA }),
      now: Date.now, enabled: true });
    const contexts = createSyntheticMeetingContextSource();
    const meeting = createSyntheticMeetingService({ ...base(0), contexts });
    if (initialize) {
      const operator = contexts.issue({ ...scope, kind: "operator" });
      const { id } = await meeting.initialize(operator, { title: "Synthetic task tools room",
        context: "Synthetic room for the seat task tools smoke.", tasks: {}, confirm: true, synthetic: true });
      await meeting.operate(operator, "open", { roomId: id, confirm: true });
    }
    // A legacy meeting credential of this room: it must never reach the task tools.
    const legacy = contexts.issue({ ...scope, kind: "agent", seat: "dot", scopes: SCOPES, userId: "1",
      grantId: "00000000-0000-4000-8000-00000000000c", approvedAt: Date.now() });
    const gate = createSeatCredentialTaskGate({ ...base(0), limits: LIMITS, requestsPerMinute: RATE, cursorTtlMs: CURSOR_TTL });
    const server = createPortableMeetingMcpHttp({ enabled: true, meeting, contexts, environment: scope.environment,
      officeId: scope.officeId, roomPartition: scope.roomId,
      resolveContext: value => value === "Bearer synthetic-legacy-c-dot" ? legacy : undefined, officeTasks: { gate } });
    servers.add(server);
    const url = await server.start();
    assert.match(url, /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/mcp$/);
    const push = { ...base(1), recipient: "dot", grantRef: grantOf("dot"), limits: PUSH };
    const fixture = { ...base(1), grantRef: grantOf("dot"), limits: { batchSize: PUSH.batchSize } };
    return {
      url,
      setup: createRoomTaskService({ ...base(1), limits: LIMITS }),
      issuer: createSyntheticSeatCredentialIssuer(base(1)),
      // The synthetic push to Dot and its acceptance start, as the background worker would run them.
      deliver: () => createRoomOutboxDispatcher(push).runOnce(message => createSyntheticRecipientSink(push).receive(message)),
      prepare: () => createDotExecutionGate(fixture).prepare(),
      reconcile: () => createDotReportRecovery(fixture).reconcile(),
    };
  }

  const timed = () => AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  async function connect(url, authorization) {
    signal.throwIfAborted();
    const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: authorization },
      signal } });
    const client = new Client({ name: "synthetic-office-task-smoke", version: "0.1.0" });
    clients.add(client);
    await client.connect(transport);
    return { client, transport, authorization };
  }
  const names = async ({ client }) => (await client.listTools(undefined, { signal: timed(), timeout: 5000 })).tools
    .map(tool => tool.name).sort();
  /** A protocol refusal (unknown tool, invalid input) arrives as an error carrying the public text only. */
  async function call({ client }, name, args) {
    signal.throwIfAborted();
    let response;
    try {
      response = await client.callTool({ name, arguments: args }, undefined, { signal: timed(), timeout: 5000 });
    } catch (error) {
      signal.throwIfAborted();
      response = { isError: true, protocol: true, content: [{ type: "text", text: String(error?.message) }] };
    }
    texts.push(JSON.stringify(response));
    return response;
  }
  const data = response => {
    assert.notEqual(response.isError, true);
    return JSON.parse(response.content[0].text);
  };
  const refusal = response => {
    assert.equal(response.isError, true);
    const { text } = response.content[0];
    if (response.protocol) {
      assert.ok(text.endsWith(PUBLIC));
      return PUBLIC;
    }
    return text === PUBLIC ? PUBLIC : JSON.parse(text);
  };
  const write = (session, fields) => call(session, "office_task_write", { schema: "ai-office.write.v1", synthetic: true,
    attempt: 1, ...fields, payload: fields.payload ?? {} });
  const inbox = (session, cursor = null, limit = 50) => call(session, "office_inbox_read", { cursor, limit });
  /** A bare JSON-RPC POST, for the HTTP status of a stale credential or session. */
  async function raw(url, headers, payload) {
    const response = await fetch(url, { method: "POST", redirect: "error", signal: timed(), headers: { ...WIRE, ...headers },
      body: JSON.stringify(payload ?? { jsonrpc: "2.0", id: 9, method: "tools/list" }) });
    texts.push(await response.text());
    return response.status;
  }
  const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {},
    clientInfo: { name: "synthetic-stale", version: "0" } } };
  async function issue(issuer, seat, scopes = SEAT_SCOPES) {
    const { bearer } = await issuer.issue({ seat, grantRef: grantOf(seat), scopes: [...scopes], ttlMs: CREDENTIAL_TTL });
    bearers.add(bearer);
    return "Bearer " + bearer;
  }

  try {
    // Generation 1. Only the fixture creates grants and credentials; no tool can.
    let world = await build({ initialize: true });
    signal.throwIfAborted();
    for (const seat of SEATS) {
      await world.setup.putGrant({ grantRef: grantOf(seat), kind: "agent", seat, expiresAt: Date.now() + GRANT_TTL });
    }
    const auth = { dot: await issue(world.issuer, "dot"), claude: await issue(world.issuer, "claude"),
      grok: await issue(world.issuer, "grok", READ_ONLY) };
    const dot = await connect(world.url, auth.dot), claude = await connect(world.url, auth.claude);
    let grok = await connect(world.url, auth.grok);
    assert.equal(dot.client.getServerVersion()?.name, "portable-synthetic-office-tasks");
    assert.deepEqual(await names(dot), TOOLS);
    assert.deepEqual(await names(claude), TOOLS);

    // Wrong scope: a read-only credential has no write or ACK tool.
    assert.deepEqual(await names(grok), ["office_event_read", "office_inbox_read", "office_task_read"]);
    assert.equal(refusal(await write(grok, { taskId: "tg", eventId: "x", expectedVersion: 0, type: "task.created",
      payload: { title: "Not allowed", assignee: "grok", acceptance: ACCEPTANCE, dependsOn: [] } })), PUBLIC);
    assert.equal(refusal(await call(grok, "office_inbox_ack", { ackCursor: "syn-cur_a1g1_" + "A".repeat(43) })), PUBLIC);
    // Legacy: the meeting credential sees only meeting tools, and a seat session has no meeting tool.
    const legacy = await connect(world.url, "Bearer synthetic-legacy-c-dot");
    assert.deepEqual(await names(legacy), MEETING_TOOLS);
    for (const name of TOOLS) assert.equal(refusal(await call(legacy, name, { taskId: "tc" })), PUBLIC);
    assert.equal(refusal(await call(dot, "get_packet", { roomId: "x" })), PUBLIC);
    // Rotation: Grok's read-only credential is replaced; its open session and a new one are both refused.
    const narrow = grok;
    auth.grok = await issue(world.issuer, "grok");
    assert.equal(await raw(world.url, { Authorization: narrow.authorization, "Mcp-Session-Id": narrow.transport.sessionId }), 401);
    assert.equal(await raw(world.url, { Authorization: narrow.authorization }, initialize), 401);
    grok = await connect(world.url, auth.grok);
    assert.deepEqual(await names(grok), TOOLS);
    // A session belongs to the credential that opened it: another seat's valid bearer cannot use it.
    assert.equal(await raw(world.url, { Authorization: auth.claude, "Mcp-Session-Id": dot.transport.sessionId }), 404);
    assert.equal(await raw(world.url, { Authorization: auth.grok, "Mcp-Session-Id": narrow.transport.sessionId }), 404);

    // Dot creates and assigns one task to each lead.
    for (const [lead, taskId] of Object.entries(LEADS)) {
      const created = data(await write(dot, { taskId, eventId: "e0", expectedVersion: 0, type: "task.created",
        payload: { title: "Synthetic check for " + lead, assignee: lead, acceptance: ACCEPTANCE, dependsOn: [] } }));
      assert.deepEqual(created.event.actor, { kind: "agent", seat: "dot" });
      assert.equal(created.task.state, "assigned");
    }
    // Each lead reads its own inbox, acknowledges, ACKs the item, starts and reports.
    const session = { claude, grok };
    const firstAck = {};
    for (const [lead, taskId] of Object.entries(LEADS)) {
      const page = data(await inbox(session[lead]));
      assert.deepEqual(page.items.map(item => [item.eventRef.taskId, item.eventRef.eventId, item.requires]),
        [[taskId, "e0", "acknowledgement"]]);
      assert.match(page.items[0].ackCursor, /^syn-cur_a/);
      data(await write(session[lead], { taskId, eventId: "e1", expectedVersion: 1, type: "task.acknowledged" }));
      firstAck[lead] = { cursor: page.items[0].ackCursor,
        result: data(await call(session[lead], "office_inbox_ack", { ackCursor: page.items[0].ackCursor })) };
      assert.deepEqual([firstAck[lead].result.advanced, firstAck[lead].result.pending], [true, 0]);
      data(await write(session[lead], { taskId, eventId: "e2", expectedVersion: 2, type: "task.started" }));
      const reported = data(await write(session[lead], { taskId, eventId: "e3", expectedVersion: 3, type: "task.reported",
        payload: REPORT }));
      assert.deepEqual([reported.event.actor, reported.task.state], [{ kind: "agent", seat: lead }, "reported"]);
    }

    // Cross-seat, self-verification and credential-content refusals leave the main stream as it was.
    const leadCursor = firstAck.claude.cursor;
    let before = stream(await records());
    assert.deepEqual(refusal(await call(grok, "office_task_read", { taskId: "tc" })), FORBIDDEN);
    assert.deepEqual(refusal(await call(grok, "office_event_read", { taskId: "tc", attempt: 1, eventId: "e0" })), FORBIDDEN);
    assert.deepEqual(refusal(await write(claude, { taskId: "tg", eventId: "x1", expectedVersion: 4, type: "progress.posted",
      payload: { done: "d", current: "c", nextCheckpoint: "n" } })), FORBIDDEN);
    assert.deepEqual(refusal(await write(claude, { taskId: "tc", eventId: "x2", expectedVersion: 4, type: "task.verified",
      payload: VERIFY })), FORBIDDEN);
    assert.deepEqual(refusal(await call(grok, "office_inbox_ack", { ackCursor: leadCursor })), CURSOR_REJECTED);
    // Credential material in tool input: a whole bearer, a bearer body, a grant name. Refused before storage.
    for (const canary of [auth.grok.slice(7), auth.dot.slice(16), grantOf("claude")]) {
      assert.deepEqual(refusal(await write(claude, { taskId: "tc", eventId: "x3", expectedVersion: 4, type: "progress.posted",
        payload: { done: "d", current: "Synthetic " + canary, nextCheckpoint: "n" } })),
      { code: "E_CREDENTIAL_CONTENT", status: 400 });
    }
    assert.deepEqual(stream(await records()), before);

    // The synthetic push reaches Dot and starts acceptance once for each report.
    const pushed = await world.deliver();
    assert.equal(pushed.length, 6);
    assert.ok(pushed.every(outcome => outcome.state === "delivered"));
    const ready = await world.prepare();
    assert.equal(ready.seqs.length, 2);
    let stored = await records();
    assert.deepEqual(keys(stored, "start:"), ["start:tc:1:e3", "start:tg:1:e3"]);
    assert.deepEqual(keys(stored, "ready:"), ["ready:tc:1:e3", "ready:tg:1:e3"]);

    // Dot reads, reviews and verifies both reports, ACKs its inbox and closes Claude's task.
    const dotPage = data(await inbox(dot));
    const reports = dotPage.items.filter(item => item.requires === "verification");
    assert.deepEqual(reports.map(item => item.eventRef.taskId).sort(), ["tc", "tg"]);
    const verified = {};
    for (const taskId of Object.values(LEADS)) {
      assert.equal(data(await call(dot, "office_task_read", { taskId })).state, "reported");
      const event = data(await call(dot, "office_event_read", { taskId, attempt: 1, eventId: "e3" }));
      assert.deepEqual([event.type, event.payload.checklist[0].selfReported], ["task.reported", "pass"]);
      verified[taskId] = data(await write(dot, { taskId, eventId: "e4", expectedVersion: 4, type: "task.verified",
        payload: VERIFY }));
      assert.equal(verified[taskId].task.state, "verified");
    }
    assert.equal(data(await call(dot, "office_inbox_ack", { ackCursor: dotPage.items.at(-1).ackCursor })).pending, 0);
    assert.equal(data(await write(dot, { taskId: "tc", eventId: "e5", expectedVersion: 5, type: "task.closed" })).task.state,
      "closed");

    // Claude reads but ACKs nothing more; Grok reads its verification and ACKs nothing more either.
    const claudePage = data(await inbox(claude, null, 1));
    assert.deepEqual([claudePage.items[0].eventRef.eventId, claudePage.hasMore], ["e4", true]);
    assert.deepEqual(data(await inbox(grok)).items.map(item => item.eventRef.eventId), ["e4"]);
    const grokPage = data(await inbox(grok));

    // Claude's credential is revoked while it holds a cursor. Then the same instance crashes and restarts.
    await world.issuer.revoke({ seat: "claude" });
    const stale = { claude: claude.authorization, claudeSession: claude.transport.sessionId, grokSession: grok.transport.sessionId };
    assert.ok(stale.claudeSession && stale.grokSession);
    before = await records();
    const instance = async () => (await query(`SELECT system_identifier::text AS id, pg_postmaster_start_time()::text AS started
      FROM pg_control_system()`)).rows[0];
    const previous = await instance();
    await closeServers();
    await endPools();
    signal.throwIfAborted();
    await restartPostgres();
    signal.throwIfAborted();

    // Generation 2: new pools, gate, issuer, listener and client sessions on the same data.
    world = await build({ initialize: false });
    // The same cluster, started again, with the same committed records.
    const restarted = await instance();
    assert.equal(restarted.id, previous.id);
    assert.notEqual(restarted.started, previous.started);
    assert.deepEqual(await records(), before);
    assert.equal(await raw(world.url, { Authorization: stale.claude }, initialize), 401);
    assert.equal(await raw(world.url, { Authorization: stale.claude, "Mcp-Session-Id": stale.claudeSession }), 401);
    // An active credential still needs a new session: the old one died with the old listener.
    assert.equal(await raw(world.url, { Authorization: auth.grok, "Mcp-Session-Id": stale.grokSession }), 404);
    // A new credential for Claude cannot use the cursors of the revoked one.
    auth.claude = await issue(world.issuer, "claude");
    const claude2 = await connect(world.url, auth.claude);
    assert.deepEqual(refusal(await call(claude2, "office_inbox_ack", { ackCursor: claudePage.items[0].ackCursor })),
      CURSOR_REJECTED);
    assert.deepEqual(refusal(await inbox(claude2, claudePage.nextCursor)), CURSOR_REJECTED);
    assert.deepEqual(stream(await records()), stream(before));
    // Both leads resume from their last ACK: nothing skipped, nothing repeated.
    assert.deepEqual(data(await inbox(claude2)).items.map(item => item.eventRef.eventId), ["e4", "e5"]);
    const grok2 = await connect(world.url, auth.grok);
    assert.deepEqual(data(await inbox(grok2)).items.map(item => item.eventRef.eventId), ["e4"]);
    assert.deepEqual(data(await call(grok2, "office_inbox_ack", { ackCursor: firstAck.grok.cursor })),
      { ...firstAck.grok.result, advanced: false, pending: 1 });
    assert.equal(data(await call(grok2, "office_inbox_ack", { ackCursor: grokPage.items[0].ackCursor })).pending, 0);

    // No push, recovery or acceptance start repeats, and a replayed verification is the same event.
    assert.deepEqual(await world.deliver(), []);
    assert.deepEqual(await world.reconcile(), { seqs: [], more: false });
    assert.deepEqual((await world.prepare()).seqs, []);
    const dot2 = await connect(world.url, auth.dot);
    assert.deepEqual(data(await write(dot2, { taskId: "tg", eventId: "e4", expectedVersion: 4, type: "task.verified",
      payload: VERIFY })), verified.tg);
    stored = await records();
    for (const key of ["start:tc:1:e3", "start:tg:1:e3", "ready:tc:1:e3", "ready:tg:1:e3"]) {
      assert.deepEqual(stored[key], before[key]);
    }
    assert.equal(stored.seq, before.seq);

    // Dot closes Grok's task; both leads ACK through the end.
    assert.equal(data(await write(dot2, { taskId: "tg", eventId: "e5", expectedVersion: 5, type: "task.closed" })).task.state,
      "closed");
    for (const lead of [claude2, grok2]) {
      const page = data(await inbox(lead));
      assert.equal(page.items.at(-1).eventRef.eventId, "e5");
      assert.equal(data(await call(lead, "office_inbox_ack", { ackCursor: page.items.at(-1).ackCursor })).pending, 0);
    }
    stored = await records();
    assertStream(stored, 12);
    assert.deepEqual([stored["task:tc"].state, stored["task:tg"].state], ["closed", "closed"]);
    assert.deepEqual(keys(stored, "start:"), ["start:tc:1:e3", "start:tg:1:e3"]);
    assert.deepEqual(keys(stored, "ready:"), ["ready:tc:1:e3", "ready:tg:1:e3"]);
    for (const type of ["task.created", "task.reported", "task.verified", "task.closed"]) {
      assert.equal(Object.values(stored).filter(value => value?.type === type).length, 2, type);
    }
    assert.deepEqual(["claude", "grok"].map(seat => stored["inbox:" + seat].highWater),
      ["claude", "grok"].map(seat => stored["inbox:" + seat].last));
    // Three credentials per generation at most were live, each seat with its own grant.
    assert.deepEqual(SEATS.map(seat => stored["grant:" + grantOf(seat)]?.seat), SEATS);
    assert.ok(!keys(stored, "grant:").some(key => stored[key].kind !== "agent"));

    // Nothing secret or internal reached a client.
    const out = texts.join("\n").toLowerCase();
    const digests = keys(stored, "seat-credential:").map(key => key.slice("seat-credential:".length));
    assert.equal(digests.length, 5);
    for (const secret of [...bearers, ...[...bearers].map(value => value.slice(9)), ...digests, "grant-syn-", "syn-seat_"]) {
      assert.ok(!out.includes(secret.toLowerCase()), "secret in a response");
    }
    assert.doesNotMatch(out, /(?:ack|page)_[0-9a-f]{8}-/);
  } finally {
    try { await closeServers(); }
    finally { await endPools(); }
  }
}
