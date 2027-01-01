// The MCP gateway, the internal client, a loopback HTTP server with the core
// adapter, and the real P1 real-seat Test gate over a room store, end to end.
// Offline fakes only: bearers come from the P1 operator in this process, the
// service key is an ephemeral fixture key, and the server binds 127.0.0.1 on a
// random port that lives for one test. Shared by the memory and PostgreSQL tests.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { request as httpRequest } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { createOfficeMcpGateway, GATEWAY_PROTOCOL_VERSIONS } from "../../src/office-mcp-gateway.mjs";
import { createCoreSeatGateHandler, createCoreSeatGateNodeListener, CORE_SEAT_GATE_PATH } from "../../src/office-core-seat-gate.mjs";
import { createCoreSeatGateClient } from "../../src/office-core-seat-gate-client.mjs";
import { createEphemeralServiceIdentity, createServiceIdentity } from "../../src/office-core-service-identity.mjs";
import { ROOM, LIMITS, setup } from "./room-seat-authority-cases.mjs";

const DAY = 24 * 60 * 60 * 1000;
const HOST = "mcp.test.invalid";
const LATEST = GATEWAY_PROTOCOL_VERSIONS.at(-1);
const CORE_LIMITS = { maxBodyBytes: 16384, maxInFlight: 4, callTimeoutMs: 5000, clockSkewMs: 5000, maxNonces: 1000 };
const CLIENT_LIMITS = { timeoutMs: 3000, maxOutstanding: 8, maxResponseBytes: 65536 };
const GATEWAY_LIMITS = { maxBodyBytes: 8192, requestsPerMinute: 120, failedAuthPerMinute: 20, maxSessions: 16,
  maxSessionsPerCredential: 4, maxPendingPerCredential: 8, sessionIdleMs: 600000, sessionMaxMs: 3600000, callTimeoutMs: 5000 };
const realSleep = (ms, signal) => delay(ms, undefined, { signal }).catch(() => {});

/** A store whose transactions wait while `held` is set, to make a call outlive its caller. */
function holdable(openStore) {
  const hold = { active: false, waiters: [] };
  const wrap = scope => {
    const port = openStore(scope);
    return { transaction: async work => {
      if (hold.active) await new Promise(resolve => hold.waiters.push(resolve));
      return port.transaction(work);
    } };
  };
  hold.release = () => { hold.active = false; for (const resolve of hold.waiters.splice(0)) resolve(); };
  return { hold, wrap };
}

/** One room, operator, core server on loopback, client and gateway. */
export async function world(driver, { coreLimits = {}, clientLimits = {} } = {}) {
  const room = await setup(driver);
  const held = holdable(room.openStore);
  const identity = createEphemeralServiceIdentity();
  const switches = { core: false, gateway: false };
  const logs = [];
  let core, server, port;
  server = createServer((req, res) => listener(req, res));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  port = server.address().port;
  core = createCoreSeatGateHandler({ enabled: true, killSwitch: () => switches.core, openStore: held.wrap, checkpoint: room.checkpoint,
    now: () => room.clock.value, sleep: realSleep, ...ROOM, identity, allowedHost: `127.0.0.1:${port}`,
    gateLimits: { limits: LIMITS, requestsPerMinute: 60, cursorTtlMs: 900000 }, limits: { ...CORE_LIMITS, ...coreLimits },
    log: entry => logs.push(entry) });
  const listener = createCoreSeatGateNodeListener(core, { maxBodyBytes: 16384, bodyTimeoutMs: 2000 });
  const sent = [];
  const recording = (options, callback) => { sent.push({ options, body: null }); const req = httpRequest(options, callback);
    const end = req.end.bind(req); req.end = body => { sent.at(-1).body = body; return end(body); }; return req; };
  const client = createCoreSeatGateClient({ enabled: true, baseUrl: `http://127.0.0.1:${port}`, identity,
    limits: { ...CLIENT_LIMITS, ...clientLimits }, now: () => room.clock.value, transport: recording });
  const gateway = createOfficeMcpGateway({ enabled: true, killSwitch: () => switches.gateway, gate: client, allowedHost: HOST,
    bearerPattern: /^aot_[A-Za-z0-9_-]{43}$/, limits: GATEWAY_LIMITS, now: () => room.clock.value, sleep: realSleep });
  return { room, held, identity, switches, logs, core, client, gateway, port, sent, server,
    async close() {
      held.hold.release();
      await new Promise(resolve => server.close(resolve));
      server.closeAllConnections?.();
      await room.cleanup();
    } };
}

const rpc = (id, method, params) => ({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
function mcpRequest(message, { bearer, session, version }) {
  const headers = { host: HOST, authorization: "Bearer " + bearer, "content-type": "application/json",
    accept: "application/json, text/event-stream" };
  if (session) headers["mcp-session-id"] = session;
  if (version) headers["mcp-protocol-version"] = version;
  return { method: "POST", path: "/mcp", headers, body: Buffer.from(JSON.stringify(message)) };
}
/** An MCP session for one bearer; call(name, args) returns the tool's parsed JSON, or { error }. */
async function session(gateway, bearer) {
  const init = await gateway.handle(mcpRequest(rpc(1, "initialize", { protocolVersion: LATEST, capabilities: {},
    clientInfo: { name: "fixture", version: "1" } }), { bearer }));
  assert.equal(init.status, 200, init.body);
  const id = init.headers["mcp-session-id"], version = JSON.parse(init.body).result.protocolVersion;
  const ready = await gateway.handle(mcpRequest({ jsonrpc: "2.0", method: "notifications/initialized" }, { bearer, session: id, version }));
  assert.equal(ready.status, 202);
  let next = 2;
  const raw = (message, as = bearer) => gateway.handle(mcpRequest(message, { bearer: as, session: id, version }));
  return {
    id, raw,
    async list() { return JSON.parse((await raw(rpc(next++, "tools/list"))).body).result.tools.map(tool => tool.name); },
    async call(name, args) {
      const response = await raw(rpc(next++, "tools/call", { name, arguments: args }));
      if (response.status !== 200) return { httpStatus: response.status };
      const result = JSON.parse(response.body).result;
      const value = JSON.parse(result.content[0].text);
      return result.isError ? { error: value } : value;
    },
  };
}
const write = (taskId, type, expectedVersion, eventId, payload, attempt = 1) =>
  ({ schema: "ai-office.write.v1", synthetic: true, taskId, attempt, eventId, expectedVersion, type, payload });
const created = (taskId, assignee) => write(taskId, "task.created", 0, "c0", { title: "Fictional Test task " + taskId, assignee,
  acceptance: [{ id: "ok", check: "Check", evidence: "Inline" }], dependsOn: [] });

/** A signed request made by hand, for the refusal cases. */
function signed(w, payload, { identity = w.identity, time = w.room.clock.value, nonce = "ab".repeat(16), headers = {}, body } = {}) {
  const bytes = body ?? Buffer.from(JSON.stringify(payload));
  return { method: "POST", path: CORE_SEAT_GATE_PATH, body: bytes, headers: { host: `127.0.0.1:${w.port}`,
    "content-type": "application/json", "x-office-service-key": identity.keyId, "x-office-service-time": String(time),
    "x-office-service-nonce": nonce, "x-office-service-signature": identity.sign({ method: "POST", path: CORE_SEAT_GATE_PATH,
      time, nonce, body: bytes }), ...headers } };
}
const until = async (check, ms = 3000) => {
  const end = Date.now() + ms;
  while (!check()) { if (Date.now() > end) throw new Error("timed out"); await delay(10); }
};

export function coreSeatGateCases(driver) {
  return {
    async "three seats through gateway, client, core and the P1 gate across the task lifecycle"() {
      const w = await world(driver);
      try {
        await w.room.operator.init();
        const bearer = {};
        for (const seat of ["dot", "claude", "grok"]) bearer[seat] = (await w.room.operator.issue({ seat, ttlMs: DAY })).bearer;
        const dot = await session(w.gateway, bearer.dot), claude = await session(w.gateway, bearer.claude),
          grok = await session(w.gateway, bearer.grok);
        assert.deepEqual(await dot.list(), ["office_task_write", "office_task_read", "office_event_read", "office_inbox_read", "office_inbox_ack"]);
        // Dot hosts: one task for each lead.
        assert.equal((await dot.call("office_task_write", created("t1", "claude"))).task.state, "assigned");
        assert.equal((await dot.call("office_task_write", created("t2", "grok"))).task.state, "assigned");
        // Claude works its own task through to the report; Dot verifies and closes it.
        assert.equal((await claude.call("office_task_write", write("t1", "task.acknowledged", 1, "a1", {}))).task.state, "acknowledged");
        assert.equal((await claude.call("office_task_write", write("t1", "task.started", 2, "a2", {}))).task.state, "in_progress");
        const report = await claude.call("office_task_write", write("t1", "task.reported", 3, "a3",
          { checklist: [{ criterionId: "ok", selfReported: "pass", inlineEvidence: "rows" }], limitations: [] }));
        assert.deepEqual(report.event.actor, { kind: "agent", seat: "claude" });
        // Dot's inbox holds Claude's acknowledgement, start and report, in order.
        const inbox = await dot.call("office_inbox_read", { cursor: null, limit: 10 });
        assert.deepEqual(inbox.items.map(item => item.eventRef.eventId), ["a1", "a2", "a3"]);
        assert.ok(inbox.items.every(item => /^aot-cur_/.test(item.ackCursor)));
        assert.equal((await dot.call("office_inbox_ack", { ackCursor: inbox.items[2].ackCursor })).pending, 0);
        await dot.call("office_task_write", write("t1", "task.verified", 4, "d4", { schema: "ai-office.verification.v1", synthetic: true,
          reportEventId: "a3", checks: [{ criterionId: "ok", result: "pass", method: "Dot parsed it" }] }));
        assert.equal((await dot.call("office_task_write", write("t1", "task.closed", 5, "d5", {}))).task.state, "closed");
        assert.equal((await claude.call("office_event_read", { taskId: "t1", attempt: 1, eventId: "d5" })).type, "task.closed");
        // Grok has its own task and no view of Claude's; leads cannot host.
        assert.equal((await grok.call("office_task_write", write("t2", "task.acknowledged", 1, "g1", {}))).task.state, "acknowledged");
        assert.deepEqual((await grok.call("office_task_read", { taskId: "t1" })).error, { code: "E_FORBIDDEN", status: 403 });
        assert.deepEqual((await claude.call("office_task_write", created("t3", "claude"))).error, { code: "E_FORBIDDEN", status: 403 });
        assert.deepEqual((await claude.call("office_task_write", write("t2", "task.started", 2, "x1", {}))).error,
          { code: "E_FORBIDDEN", status: 403 });
        // A session belongs to its bearer: another seat's bearer on it is refused without reaching the tools.
        assert.equal((await claude.raw(rpc(99, "tools/list"), bearer.grok)).status, 404);
        // Nothing the core logs or the gateway returns holds a bearer, grant, signature or nonce.
        const logged = JSON.stringify(w.logs);
        for (const secret of [...Object.values(bearer), "grant-seat", w.sent[0].options.headers["x-office-service-signature"]]) {
          assert.ok(!logged.includes(secret));
        }
        assert.ok(w.logs.every(entry => Object.keys(entry).sort().join() === "operation,reason,request,status"));
      } finally { await w.close(); }
    },

    async "revocation, grant expiry, restore quarantine and the kill switch all reach the gateway through the core"() {
      const w = await world(driver);
      try {
        await w.room.operator.init();
        const dotBearer = (await w.room.operator.issue({ seat: "dot", ttlMs: DAY })).bearer;
        const claudeBearer = (await w.room.operator.issue({ seat: "claude", ttlMs: DAY })).bearer;
        const dot = await session(w.gateway, dotBearer);
        const claude = await session(w.gateway, claudeBearer);
        await dot.call("office_task_write", created("t1", "claude"));
        // Revocation on the operator side: the next call is refused and the session ends.
        await w.room.operator.revoke({ seat: "claude" });
        // Every request is inspected again first, so the revoked bearer stays refused.
        assert.deepEqual(await claude.call("office_task_read", { taskId: "t1" }), { httpStatus: 401 });
        assert.deepEqual(await claude.call("office_task_read", { taskId: "t1" }), { httpStatus: 401 });
        // A restored older database: every seat is quarantined by the core gate, and the gateway lets nothing through.
        const backup = await w.room.snapshot();
        const fresh = (await w.room.operator.issue({ seat: "claude", ttlMs: DAY })).bearer;
        await w.room.restore(backup);
        await assert.rejects(w.client.inspect(dotBearer), { code: "E_QUARANTINED", status: 503 });
        assert.deepEqual(await dot.call("office_task_read", { taskId: "t1" }), { httpStatus: 401 });
        await w.room.operator.resetAll();
        for (const old of [dotBearer, fresh]) await assert.rejects(w.client.inspect(old), { code: "E_UNAUTHENTICATED", status: 401 });
        const dotAgain = (await w.room.operator.issue({ seat: "dot", ttlMs: DAY })).bearer;
        assert.equal((await w.client.inspect(dotAgain)).seat, "dot");
        // The kill switch engaged while a call is inside the gate withholds the finished answer.
        w.held.hold.active = true;
        const during = w.client.readTask(dotAgain, { taskId: "t1" });
        await until(() => w.core.stats().inFlight === 1);
        w.switches.core = true;
        w.held.hold.release();
        await assert.rejects(during, { code: "E_OUTCOME_UNKNOWN", status: 504 });
        assert.deepEqual([w.logs.at(-1).reason, w.logs.at(-1).operation, w.logs.at(-1).status], ["off", "readTask", 503]);
        w.switches.core = false;
        // The core's own kill switch: nothing reaches the gate, and the gateway refuses.
        w.switches.core = true;
        await assert.rejects(w.client.inspect(dotAgain), { code: "E_CORE_UNAVAILABLE", status: 503 });
        await assert.rejects(w.client.readTask(dotAgain, { taskId: "t1" }), { code: "E_OUTCOME_UNKNOWN", status: 504 });
        assert.equal((await w.gateway.handle(mcpRequest(rpc(1, "initialize", { protocolVersion: LATEST, capabilities: {},
          clientInfo: { name: "f", version: "1" } }), { bearer: dotAgain }))).status, 401);
        assert.ok(w.logs.filter(entry => entry.reason === "off").length >= 3);
        w.switches.core = false;
        // Expiry: the credential and its grant end 24 hours after issue.
        w.room.clock.value += DAY;
        await assert.rejects(w.client.inspect(dotAgain), { code: "E_UNAUTHENTICATED", status: 401 });
      } finally { await w.close(); }
    },

    async "the core refuses unsigned, replayed, stale, foreign, forwarded and over-claiming requests before the gate"() {
      const w = await world(driver);
      try {
        await w.room.operator.init();
        const bearer = (await w.room.operator.issue({ seat: "dot", ttlMs: DAY })).bearer;
        const inspect = { operation: "inspect", bearer };
        const ok = await w.core.handle(signed(w, inspect, { nonce: "01".repeat(16) }));
        assert.equal(ok.status, 200);
        assert.equal(JSON.parse(ok.body).result.seat, "dot");
        const before = w.core.stats().requests;
        const cases = [
          [signed(w, inspect, { nonce: "01".repeat(16) }), 401, "replay"],
          [signed(w, inspect, { time: w.room.clock.value - 6000, nonce: "02".repeat(16) }), 401, "time"],
          [signed(w, inspect, { identity: createServiceIdentity({ keyId: w.identity.keyId, secret: Buffer.alloc(32, 7) }),
            nonce: "03".repeat(16) }), 401, "signature"],
          [{ ...signed(w, inspect, { nonce: "04".repeat(16) }), body: Buffer.from(JSON.stringify({ operation: "inspect",
            bearer: "aot_" + "x".repeat(43) })) }, 401, "signature"],
          [signed(w, inspect, { nonce: "05".repeat(16), headers: { "x-forwarded-for": "203.0.113.7" } }), 400, "headers"],
          [signed(w, inspect, { nonce: "06".repeat(16), headers: { authorization: "Bearer " + bearer } }), 400, "headers"],
          [signed(w, inspect, { nonce: "07".repeat(16), headers: { host: "evil.invalid" } }), 400, "host"],
          [signed(w, { ...inspect, seat: "claude" }, { nonce: "08".repeat(16) }), 400, "shape"],
          [signed(w, { operation: "readTask", bearer, input: { taskId: "t" }, roomId: "room-test-b" }, { nonce: "09".repeat(16) }), 400, "shape"],
          [signed(w, { operation: "putGrant", bearer, input: {} }, { nonce: "0a".repeat(16) }), 400, "operation"],
          [signed(w, { operation: "inspect", bearer: "syn-seat_" + "x".repeat(43) }, { nonce: "0b".repeat(16) }), 400, "shape"],
          [{ ...signed(w, inspect, { nonce: "0c".repeat(16) }), path: "/internal/seat-gate/v1/" }, 404, "path"],
          [{ ...signed(w, inspect, { nonce: "0d".repeat(16) }), method: "GET" }, 405, "method"],
        ];
        for (const [request, status, reason] of cases) {
          const response = await w.core.handle(request);
          assert.equal(response.status, status, reason);
          assert.equal(w.logs.at(-1).reason, reason);
          assert.doesNotMatch(response.body, /aot_|dot|grant|seat/);
        }
        assert.equal(w.core.stats().requests - before, cases.length);
        // A real request captured on the wire and sent again is refused as a replay.
        await w.client.inspect(bearer);
        const captured = w.sent.at(-1);
        const again = await new Promise((resolve, reject) => {
          const req = httpRequest({ ...captured.options }, res => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
          req.on("error", reject);
          req.end(captured.body);
        });
        assert.equal(again, 401);
        assert.equal(w.logs.at(-1).reason, "replay");
      } finally { await w.close(); }
    },

    async "a caller that gives up learns nothing; the core keeps its bound and the same write settles the outcome"() {
      const w = await world(driver, { coreLimits: { maxInFlight: 2, callTimeoutMs: 20000 }, clientLimits: { timeoutMs: 200 } });
      try {
        await w.room.operator.init();
        const bearer = (await w.room.operator.issue({ seat: "dot", ttlMs: DAY })).bearer;
        await w.client.write(bearer, created("t1", "claude"));
        const request = write("t1", "next_step.set", 1, "p1", { action: "Check the CSV", owner: "claude", trigger: "On report" });
        w.held.hold.active = true;
        const calls = [w.client.write(bearer, request), w.client.readTask(bearer, { taskId: "t1" }),
          w.client.readTask(bearer, { taskId: "t1" })];
        const settled = await Promise.allSettled(calls);
        assert.ok(settled.every(item => item.status === "rejected" && item.reason.code === "E_OUTCOME_UNKNOWN"),
          settled.map(item => item.reason?.code).join());
        // Two gate calls still run after their callers left (and after the core stopped waiting for them);
        // the third was refused, never started.
        await until(() => w.logs.filter(entry => entry.reason === "caller_left").length === 2);
        assert.equal(w.core.stats().inFlight, 2);
        assert.ok(w.logs.some(entry => entry.reason === "busy"));
        assert.equal(w.client.stats().outstanding, 0);
        w.held.hold.release();
        await until(() => w.core.stats().inFlight === 0);
        // The write committed after its caller gave up; sending the same write returns that committed result once.
        const replay = await w.client.write(bearer, request);
        assert.deepEqual([replay.event.eventId, replay.task.version], ["p1", 2]);
        assert.deepEqual(await w.client.write(bearer, request), replay);
        assert.equal((await w.client.readTask(bearer, { taskId: "t1" })).version, 2);
        // An aborted caller is answered at once rather than at its timeout, while its call keeps its core slot.
        const patient = createCoreSeatGateClient({ enabled: true, baseUrl: `http://127.0.0.1:${w.port}`, identity: w.identity,
          limits: { ...CLIENT_LIMITS, timeoutMs: 20000 }, now: () => w.room.clock.value });
        w.held.hold.active = true;
        const aborted = new AbortController();
        const pending = patient.readTask(bearer, { taskId: "t1" }, { signal: aborted.signal });
        await until(() => w.core.stats().inFlight === 1);
        const started = Date.now();
        aborted.abort();
        await assert.rejects(pending, { code: "E_OUTCOME_UNKNOWN", status: 504 });
        assert.ok(Date.now() - started < 2000);
        assert.equal(w.core.stats().inFlight, 1);
        w.held.hold.release();
        await until(() => w.core.stats().inFlight === 0);
      } finally { await w.close(); }
    },
  };
}
