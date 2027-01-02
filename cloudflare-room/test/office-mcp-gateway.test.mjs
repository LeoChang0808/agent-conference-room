// The real-seat Test MCP gateway against an offline fake seat gate. No socket,
// port, domain, token, database or provider: requests are plain objects, and
// the Node listener gets fake request and response objects.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import test from "node:test";
import { createGatewayNodeListener, createOfficeMcpGateway, GATEWAY_LIMIT_BOUNDS, GATEWAY_PROTOCOL_VERSIONS, GATEWAY_TOOLS, MEETING_DISPATCH_GATEWAY_TOOL, MEETING_GATEWAY_TOOLS,
  TRIAGE_TOOLS }
  from "../src/office-mcp-gateway.mjs";

const HOST = "mcp.test.invalid";
const NOW = Date.parse("2030-01-01T00:00:00Z"), MINUTE = 60000;
const ALL = ["office.task:read", "office.task:write", "office.inbox:read", "office.inbox:ack"];
const OPS = ["write", "readTask", "readEvent", "readInbox", "ackInbox"];
const BEARERS = Object.freeze({ claude: "aot_" + "c".repeat(43), dot: "aot_" + "d".repeat(43), grok: "aot_" + "g".repeat(43) });
const PATTERN = /^aot_[A-Za-z0-9_-]{43}$/;
// Fixture values, not approved limits.
const LIMITS = { maxBodyBytes: 4096, requestsPerMinute: 30, failedAuthPerMinute: 5, maxSessions: 4, maxSessionsPerCredential: 2,
  maxPendingPerCredential: 3, sessionIdleMs: 600000, sessionMaxMs: 3600000, callTimeoutMs: 1000 };
const LATEST = GATEWAY_PROTOCOL_VERSIONS.at(-1);
const turn = () => new Promise(resolve => setImmediate(resolve));

function fakeClock() {
  const timers = new Set();
  const clock = {
    value: NOW, now: () => clock.value,
    sleep(ms, signal) {
      return new Promise(resolve => {
        if (signal.aborted) return resolve();
        const timer = { at: clock.value + ms };
        const done = () => { timers.delete(timer); resolve(); };
        timer.fire = done;
        signal.addEventListener("abort", done, { once: true });
        timers.add(timer);
      });
    },
    advance(ms) {
      clock.value += ms;
      for (const timer of [...timers]) if (timer.at <= clock.value) timer.fire();
    },
    pending: () => timers.size,
  };
  return clock;
}

/** An offline stand-in for the seat gate: the same interface, no storage. */
function fakeGate() {
  const creds = new Map(Object.entries(BEARERS).map(([seat, bearer]) => [bearer, { seat, scopes: [...ALL] }]));
  const calls = [];
  const denied = () => Object.assign(new Error("denied"), { code: "E_UNAUTHENTICATED", status: 401 });
  const check = bearer => {
    const held = creds.get(bearer);
    if (!held) throw denied();
    return held;
  };
  // A deferred call waits until the test settles it, then runs as usual.
  const later = (name, bearer, options, run) => {
    if (!fake.defer?.(name, bearer)) return run();
    return new Promise((resolve, reject) => {
      fake.waiting.push({ name, signal: options?.signal, resolve: () => Promise.resolve().then(run).then(resolve, reject),
        reject: error => reject(error) });
    });
  };
  const gate = {
    async inspect(bearer, options) {
      calls.push(["inspect"]);
      fake.signals.push(options?.signal);
      if (fake.hang === "inspect") return new Promise(() => {});
      return later("inspect", bearer, options, () => {
        const { seat, scopes } = check(bearer);
        return { seat, scopes: [...scopes] };
      });
    },
  };
  for (const op of OPS) {
    gate[op] = async (bearer, input, options) => {
      calls.push([op, input]);
      fake.signals.push(options?.signal);
      if (fake.hang === op) return new Promise(() => {});
      return later(op, bearer, options, () => {
        check(bearer);
        if (fake.failWith) throw fake.failWith;
        fake.effects.push(op);
        return { ok: true, op, seat: creds.get(bearer).seat };
      });
    };
  }
  const fake = { gate, creds, calls, hang: null, failWith: null, defer: null, waiting: [], signals: [], effects: [],
    ops: () => calls.filter(([name]) => name !== "inspect") };
  return fake;
}

function world(options = {}) {
  const { limits = {}, killSwitch } = options;
  // An explicit undefined stays undefined, so the default-off case is tested as given.
  const enabled = Object.hasOwn(options, "enabled") ? options.enabled : true;
  const clock = fakeClock(), fake = fakeGate(), logs = [];
  const state = { engaged: false };
  const gateway = createOfficeMcpGateway({ enabled, killSwitch: killSwitch ?? (() => state.engaged), gate: fake.gate,
    allowedHost: HOST, bearerPattern: PATTERN, limits: { ...LIMITS, ...limits }, now: clock.now, sleep: clock.sleep,
    log: entry => logs.push(entry) });
  return { clock, fake, logs, state, gateway };
}

function request(message, { method = "POST", path = "/mcp", bearer = BEARERS.claude, session, version, headers = {}, body } = {}) {
  const base = { host: HOST, authorization: "Bearer " + bearer, "content-type": "application/json",
    accept: "application/json, text/event-stream" };
  if (session) base["mcp-session-id"] = session;
  if (version) base["mcp-protocol-version"] = version;
  const all = { ...base, ...headers };
  for (const [name, value] of Object.entries(all)) if (value === undefined) delete all[name];
  return { method, path, headers: all,
    body: body ?? (message === undefined ? undefined : Buffer.from(typeof message === "string" ? message : JSON.stringify(message))) };
}
const rpc = (id, method, params) => ({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
const note = (method, params) => ({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
const json = response => JSON.parse(response.body);
const initParams = (protocolVersion = LATEST) => ({ protocolVersion, capabilities: {}, clientInfo: { name: "fake", version: "1" } });

async function open(gateway, bearer = BEARERS.claude, protocolVersion = LATEST) {
  const init = await gateway.handle(request(rpc(1, "initialize", initParams(protocolVersion)), { bearer }));
  assert.equal(init.status, 200, init.body);
  const session = init.headers["mcp-session-id"];
  const version = json(init).result.protocolVersion;
  const ready = await gateway.handle(request(note("notifications/initialized"), { bearer, session, version }));
  assert.equal(ready.status, 202);
  const call = (message, options = {}) => gateway.handle(request(message, { bearer, session, version, ...options }));
  return { session, version, call };
}
const tool = (id, name, args) => rpc(id, "tools/call", { name, arguments: args });
const ARGS = {
  office_task_write: { schema: "ai-office.write.v1", synthetic: true, taskId: "t", attempt: 1, eventId: "e1",
    expectedVersion: 0, type: "task.created", payload: { title: "A" } },
  office_task_read: { taskId: "t" },
  office_event_read: { taskId: "t", attempt: 1, eventId: "e1" },
  office_inbox_read: { cursor: null, limit: 10 },
  office_inbox_ack: { ackCursor: "aot-cursor-1" },
};

test("off unless enabled, and the kill switch fails closed", async () => {
  for (const enabled of [undefined, false, "true", 1]) {
    const w = world({ enabled });
    const response = await w.gateway.handle(request(rpc(1, "initialize", initParams())));
    assert.equal(response.status, 503);
    assert.deepEqual(w.fake.calls, []);
  }
  for (const killSwitch of [() => true, () => undefined, () => "false", () => 0, () => { throw new Error("unreadable"); }]) {
    const w = world({ killSwitch });
    assert.equal((await w.gateway.handle(request(rpc(1, "initialize", initParams())))).status, 503);
    assert.deepEqual(w.fake.calls, []);
  }
  // Flipping the switch ends every session; turning it back does not revive them.
  const w = world();
  const a = await open(w.gateway);
  assert.equal(w.gateway.sessionCount(), 1);
  w.state.engaged = true;
  assert.equal((await a.call(rpc(2, "ping"))).status, 503);
  assert.equal(w.gateway.sessionCount(), 0);
  w.state.engaged = false;
  assert.equal((await a.call(rpc(3, "ping"))).status, 404);
  assert.ok(w.logs.some(entry => entry.reason === "off"));
});

test("the server must fix the gate, host, bearer pattern and every limit", () => {
  const { fake } = world();
  const clock = fakeClock();
  const options = { enabled: true, killSwitch: () => false, gate: fake.gate, allowedHost: HOST, bearerPattern: PATTERN,
    limits: LIMITS, now: clock.now, sleep: clock.sleep };
  createOfficeMcpGateway(options);
  const { write, ...noWrite } = fake.gate;
  for (const change of [{ killSwitch: undefined }, { gate: undefined }, { gate: noWrite }, { allowedHost: undefined },
    { allowedHost: "HOST.example" }, { allowedHost: "a b" }, { bearerPattern: "aot_" }, { bearerPattern: /aot_/ },
    { bearerPattern: /^aot_.*$/i }, { limits: undefined }, { limits: { ...LIMITS, extra: 1 } },
    { limits: { ...LIMITS, maxBodyBytes: GATEWAY_LIMIT_BOUNDS.maxBodyBytes + 1 } }, { limits: { ...LIMITS, callTimeoutMs: 0 } },
    { limits: { ...LIMITS, sessionIdleMs: LIMITS.sessionMaxMs + 1 } },
    { limits: { ...LIMITS, maxSessionsPerCredential: LIMITS.maxSessions + 1 } }, { now: undefined }, { sleep: undefined }]) {
    assert.throws(() => createOfficeMcpGateway({ ...options, ...change }), TypeError, Object.keys(change).join());
  }
  assert.equal(typeof write, "function");
});

test("only POST and DELETE on exactly /mcp; GET stays refused until SSE is decided", async () => {
  const w = world();
  for (const path of ["/mcp/", "/mcp?x=1", "/MCP", "/%6dcp", "/", "/mcp#a", "//mcp", "/admin", "/mcp/../mcp"]) {
    assert.equal((await w.gateway.handle(request(rpc(1, "ping"), { path }))).status, 404, path);
  }
  const get = await w.gateway.handle(request(undefined, { method: "GET" }));
  assert.deepEqual([get.status, get.headers.allow], [405, "POST, DELETE"]);
  for (const method of ["PUT", "PATCH", "OPTIONS", "HEAD", "TRACE", "post"]) {
    const response = await w.gateway.handle(request(rpc(1, "ping"), { method }));
    assert.deepEqual([response.status, response.headers.allow], [405, "POST, DELETE"], method);
  }
  assert.deepEqual(w.fake.calls, []);
  assert.ok(w.logs.some(entry => entry.reason === "sse_unresolved"));
});

test("Origin, cookies, unknown headers, a wrong Host or bearer are refused before the gate", async () => {
  const w = world();
  const cases = [
    [{ origin: "https://claude.ai" }, 403], [{ origin: "null" }, 403], [{ cookie: "session=1" }, 400],
    [{ "x-http-method-override": "DELETE" }, 400], [{ "proxy-authorization": "x" }, 400], [{ "X-Upper": "1" }, 400],
    [{ "user-agent": "x".repeat(4097) }, 400], [{ host: "other.invalid" }, 421], [{ host: undefined }, 421],
    [{ authorization: undefined }, 401], [{ authorization: "Basic " + BEARERS.claude }, 401],
    [{ authorization: "Bearer syn-seat_" + "a".repeat(43) }, 401], [{ authorization: "Bearer " + BEARERS.claude + " x" }, 401],
    [{ authorization: "bearer " + BEARERS.claude }, 401], [{ authorization: "Bearer aot_short" }, 401],
  ];
  for (const [headers, status] of cases) {
    const response = await w.gateway.handle(request(rpc(1, "initialize", initParams()), { headers }));
    assert.equal(response.status, status, JSON.stringify(headers).slice(0, 80));
    if (status === 401) assert.equal(response.headers["www-authenticate"], "Bearer");
    assert.deepEqual(json(response), { error: "Request refused" });
  }
  assert.deepEqual(w.fake.calls, []);
  // Headers an edge adds are ignored.
  const edge = await w.gateway.handle(request(rpc(1, "initialize", initParams()), { headers: { "cf-ray": "1-abc",
    "cf-connecting-ip": "192.0.2.1", "x-forwarded-for": "192.0.2.1", "x-forwarded-proto": "https", "cdn-loop": "cloudflare" } }));
  assert.equal(edge.status, 200);
});

test("the body must be one JSON-RPC message within the size limit", async () => {
  const w = world();
  const cases = [
    [{ headers: { "content-type": "text/plain" } }, 415], [{ headers: { "content-type": undefined } }, 415],
    [{ headers: { accept: "application/json" } }, 406], [{ headers: { accept: "text/event-stream" } }, 406],
    [{ body: Buffer.alloc(0) }, 400], [{ body: Buffer.alloc(LIMITS.maxBodyBytes + 1, 0x20) }, 413],
    [{ body: Buffer.from([0x7b, 0xff, 0x7d]) }, 400], [{ body: Buffer.from("{") }, 400],
    [{ body: Buffer.from(JSON.stringify([rpc(1, "ping")])) }, 400],
    [{ body: Buffer.from(JSON.stringify({ ...rpc(1, "ping"), extra: 1 })) }, 400],
    [{ body: Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: null, method: "ping" })) }, 400],
    [{ body: Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1.5, method: "ping" })) }, 400],
    [{ body: Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: [] })) }, 400],
    [{ body: Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} })) }, 400],
    [{ body: Buffer.from(JSON.stringify({ jsonrpc: "1.0", id: 1, method: "ping" })) }, 400],
  ];
  for (const [options, status] of cases) {
    const response = await w.gateway.handle(request(undefined, options));
    assert.equal(response.status, status, JSON.stringify(options).slice(0, 80));
  }
  const parse = await w.gateway.handle(request(undefined, { body: Buffer.from("{") }));
  assert.deepEqual(json(parse).error.code, -32700);
  assert.equal(w.gateway.sessionCount(), 0);
  // Inside a valid session the shape rules still hold.
  const a = await open(w.gateway);
  for (const message of [{ ...rpc(2, "ping"), extra: 1 }, [rpc(3, "ping")], { jsonrpc: "2.0", id: 4, result: {} }]) {
    const response = await a.call(message);
    assert.deepEqual([response.status, json(response).error.code], [400, -32600], JSON.stringify(message));
  }
});

test("the handshake opens a bound session, and only handshake and tool methods pass", async () => {
  const w = world();
  const init = await w.gateway.handle(request(rpc(1, "initialize", initParams())));
  const session = init.headers["mcp-session-id"];
  assert.match(session, /^[A-Za-z0-9_-]{22}$/);
  assert.deepEqual(json(init), { jsonrpc: "2.0", id: 1, result: { protocolVersion: LATEST, capabilities: { tools: {} },
    serverInfo: { name: "ai-office-test-task-gateway", version: "0.1.0" } } });
  const version = LATEST;
  const call = (message, options) => w.gateway.handle(request(message, { session, version, ...options }));
  // Tools wait for notifications/initialized; ping does not.
  assert.equal(json(await call(rpc(2, "tools/list"))).error.code, -32600);
  assert.deepEqual(json(await call(rpc(3, "ping"))).result, {});
  assert.equal((await call(note("notifications/initialized"))).status, 202);
  const list = json(await call(rpc(4, "tools/list")));
  assert.deepEqual(list.result.tools.map(item => item.name), GATEWAY_TOOLS.map(item => item.name));
  for (const item of list.result.tools) assert.equal(item.inputSchema.additionalProperties, false);
  for (const method of ["resources/list", "prompts/list", "logging/setLevel", "completion/complete", "sampling/createMessage",
    "tools/unknown", "initialize/x"]) {
    assert.equal(json(await call(rpc(5, method))).error.code, -32601, method);
  }
  for (const message of [note("notifications/cancelled", { requestId: 1 }), note("notifications/progress"), note("ping"),
    rpc(6, "notifications/initialized"), rpc(7, "initialize", initParams())]) {
    assert.equal((await call(message)).status, 400, message.method);
  }
  // Session and version headers are exact.
  assert.equal((await call(rpc(8, "ping"), { session: undefined, version: undefined })).status, 400);
  assert.equal((await call(rpc(8, "ping"), { session: "A".repeat(22) })).status, 404);
  assert.equal((await call(rpc(8, "ping"), { session: "short" })).status, 400);
  assert.equal((await call(rpc(8, "ping"), { version: undefined })).status, 400);
  assert.equal((await call(rpc(8, "ping"), { version: "2024-11-05" })).status, 400);
  assert.equal((await call(rpc(8, "ping"), { bearer: BEARERS.dot })).status, 404);
  // An unsupported requested version gets the latest supported one; a supported one is kept.
  const old = await w.gateway.handle(request(rpc(9, "initialize", initParams("2024-11-05")), { bearer: BEARERS.dot }));
  assert.equal(json(old).result.protocolVersion, LATEST);
  const kept = await w.gateway.handle(request(rpc(10, "initialize", initParams(GATEWAY_PROTOCOL_VERSIONS[0])), { bearer: BEARERS.grok }));
  assert.equal(json(kept).result.protocolVersion, GATEWAY_PROTOCOL_VERSIONS[0]);
  for (const params of [{ ...initParams(), extra: 1 }, { ...initParams(), clientInfo: { name: "x" } }, { capabilities: {} }]) {
    assert.equal(json(await w.gateway.handle(request(rpc(11, "initialize", params), { bearer: BEARERS.grok }))).error.code, -32602);
  }
  // DELETE ends the session.
  assert.equal((await w.gateway.handle(request(undefined, { method: "DELETE", session, version }))).status, 204);
  assert.equal((await call(rpc(12, "ping"))).status, 404);
  assert.equal((await w.gateway.handle(request(undefined, { method: "DELETE" }))).status, 400);
  assert.deepEqual(w.fake.ops(), []);
});

test("session counts, idle time and lifetime are bounded", async () => {
  const w = world();
  await open(w.gateway, BEARERS.claude);
  await open(w.gateway, BEARERS.claude);
  assert.equal((await w.gateway.handle(request(rpc(1, "initialize", initParams())))).status, 429);
  await open(w.gateway, BEARERS.dot);
  await open(w.gateway, BEARERS.dot);
  assert.equal((await w.gateway.handle(request(rpc(1, "initialize", initParams()), { bearer: BEARERS.grok }))).status, 429);
  assert.equal(w.gateway.sessionCount(), 4);
  w.clock.advance(LIMITS.sessionIdleMs);
  assert.equal((await w.gateway.handle(request(rpc(1, "ping")))).status, 400);
  assert.equal(w.gateway.sessionCount(), 0);
  const kept = await open(w.gateway, BEARERS.grok);
  for (let at = 0; at + LIMITS.sessionIdleMs / 2 < LIMITS.sessionMaxMs; at += LIMITS.sessionIdleMs / 2) {
    w.clock.advance(LIMITS.sessionIdleMs / 2);
    // A fresh minute, so the rate limit is not what ends it.
    assert.equal((await kept.call(rpc(2, "ping"))).status, 200);
  }
  w.clock.advance(LIMITS.sessionIdleMs / 2);
  assert.equal((await kept.call(rpc(3, "ping"))).status, 404);
});

test("the five tools reach the gate with exactly their input, and nothing else does", async () => {
  const w = world();
  const a = await open(w.gateway);
  let id = 10;
  for (const item of GATEWAY_TOOLS) {
    const response = json(await a.call(tool(id++, item.name, ARGS[item.name])));
    assert.deepEqual(JSON.parse(response.result.content[0].text), { ok: true, op: item.operation, seat: "claude" });
    assert.equal(response.result.isError, undefined);
  }
  assert.deepEqual(w.fake.ops(), GATEWAY_TOOLS.map(item => [item.operation, ARGS[item.name]]));
  w.fake.calls.length = 0;
  // Unknown tools and bad input never reach an operation.
  for (const message of [tool(1, "office_meeting_reply", {}), tool(2, "office_grant_issue", {}),
    rpc(3, "tools/call", { name: "office_task_read" , arguments: ARGS.office_task_read, extra: 1 })]) {
    assert.equal(json(await a.call(message)).error.code, -32602);
  }
  const bad = [
    ["office_task_read", { taskId: "t", roomId: "room-test-a" }], ["office_task_read", { taskId: "-t" }],
    ["office_task_read", {}], ["office_task_read", undefined], ["office_event_read", { taskId: "t", attempt: 0, eventId: "e" }],
    ["office_inbox_read", { cursor: null, limit: 51 }], ["office_inbox_read", { cursor: "", limit: 1 }],
    ["office_inbox_ack", { ackCursor: "x".repeat(65) }], ["office_task_write", { ...ARGS.office_task_write, synthetic: false }],
    ["office_task_write", { ...ARGS.office_task_write, seat: "dot" }], ["office_task_write", { ...ARGS.office_task_write, payload: [] }],
  ];
  for (const [name, args] of bad) {
    const response = json(await a.call(tool(4, name, args)));
    assert.equal(response.result.isError, true, name + JSON.stringify(args));
    assert.deepEqual(JSON.parse(response.result.content[0].text), { code: "E_INVALID_REQUEST", status: 400 });
  }
  assert.deepEqual(w.fake.ops(), []);
  // Gate errors leave as fixed codes only.
  w.fake.failWith = Object.assign(new Error("version"), { code: "E_VERSION_CONFLICT", status: 409, currentVersion: 3, detail: "x" });
  assert.deepEqual(JSON.parse(json(await a.call(tool(5, "office_task_write", ARGS.office_task_write))).result.content[0].text),
    { code: "E_VERSION_CONFLICT", status: 409, currentVersion: 3 });
  w.fake.failWith = Object.assign(new Error("connection string postgres://secret"), { code: "ECONNREFUSED" });
  const hidden = await a.call(tool(6, "office_task_read", ARGS.office_task_read));
  assert.deepEqual(JSON.parse(json(hidden).result.content[0].text), { code: "E_DENIED" });
  assert.ok(!hidden.body.includes("secret"));
});

test("revocation and lost scopes apply on the very next request", async () => {
  const w = world();
  const a = await open(w.gateway);
  const d = await open(w.gateway, BEARERS.dot);
  w.fake.creds.get(BEARERS.claude).scopes = ["office.task:read"];
  assert.deepEqual(json(await a.call(rpc(2, "tools/list"))).result.tools.map(item => item.name),
    ["office_task_read", "office_event_read"]);
  assert.equal(json(await a.call(tool(3, "office_inbox_read", ARGS.office_inbox_read))).error.code, -32602);
  w.fake.creds.delete(BEARERS.claude);
  const denied = await a.call(rpc(4, "ping"));
  assert.deepEqual([denied.status, denied.headers["www-authenticate"]], [401, "Bearer"]);
  assert.equal(w.gateway.sessionCount(), 1);
  // Restored, the old session is still gone.
  w.fake.creds.set(BEARERS.claude, { seat: "claude", scopes: ALL });
  assert.equal((await a.call(rpc(5, "ping"))).status, 404);
  // Revoked between inspection and the operation: 401, and the session ends.
  const realWrite = w.fake.gate.readTask;
  w.fake.gate.readTask = async (bearer, input) => { w.fake.creds.delete(BEARERS.dot); return realWrite(bearer, input); };
  assert.equal((await d.call(tool(6, "office_task_read", ARGS.office_task_read))).status, 401);
  assert.equal(w.gateway.sessionCount(), 0);
});

test("per-credential and failed-authentication rates are bounded", async () => {
  const w = world();
  const a = await open(w.gateway);
  for (let i = 2; i < LIMITS.requestsPerMinute; i++) assert.equal((await a.call(rpc(i, "ping"))).status, 200, String(i));
  const limited = await a.call(rpc(99, "ping"));
  assert.equal(limited.status, 429);
  assert.equal(w.logs.at(-1).reason, "rate");
  // Another credential is not affected, and a new minute starts over.
  const d = await open(w.gateway, BEARERS.dot);
  assert.equal((await d.call(rpc(2, "ping"))).status, 200);
  w.clock.advance(MINUTE);
  assert.equal((await a.call(rpc(100, "ping"))).status, 200);
  // Unknown credentials: after the limit they are refused without asking the gate.
  const stranger = n => "aot_" + String(n).padStart(43, "x");
  for (let i = 0; i < LIMITS.failedAuthPerMinute; i++) {
    assert.equal((await w.gateway.handle(request(rpc(1, "ping"), { bearer: stranger(i) }))).status, 401);
  }
  const before = w.fake.calls.length;
  assert.equal((await w.gateway.handle(request(rpc(1, "ping"), { bearer: stranger(99) }))).status, 429);
  assert.equal((await w.gateway.handle(request(rpc(1, "initialize", initParams()), { bearer: BEARERS.grok }))).status, 429);
  assert.equal(w.logs.at(-1).reason, "auth_rate");
  assert.equal(w.fake.calls.length, before);
  // A credential with a live session keeps working.
  assert.equal((await a.call(rpc(101, "ping"))).status, 200);
  w.clock.advance(MINUTE);
  assert.equal((await w.gateway.handle(request(rpc(1, "initialize", initParams()), { bearer: BEARERS.grok }))).status, 200);
});

test("a gate that does not answer is cut off at the call timeout", async () => {
  const w = world();
  const a = await open(w.gateway);
  for (const [hang, why, text] of [["inspect", "gate_timeout", "Request refused"], ["readTask", "tool_timeout", "Outcome unknown"]]) {
    w.fake.hang = hang;
    const calls = w.fake.calls.length;
    const pending = a.call(tool(2, "office_task_read", ARGS.office_task_read));
    // Advance only once the hanging call itself has started.
    const started = () => w.fake.calls.slice(calls).some(([name]) => name === hang) && w.clock.pending() === 1;
    for (let i = 0; i < 50 && !started(); i++) await turn();
    assert.ok(started(), hang);
    w.clock.advance(LIMITS.callTimeoutMs);
    const response = await pending;
    assert.deepEqual([response.status, json(response).error], [504, text], hang);
    assert.equal(w.logs.at(-1).reason, why);
    w.fake.hang = null;
    w.clock.advance(MINUTE);
  }
  assert.equal(w.clock.pending(), 0);
});

test("logs and refusals carry no bearer, session ID, header, body or gate content", async () => {
  const w = world();
  const canary = "CANARY7f3a";
  const secretBearer = "aot_" + canary + "x".repeat(43 - canary.length);
  w.fake.creds.set(secretBearer, { seat: "grok", scopes: ALL });
  const a = await open(w.gateway, secretBearer);
  const responses = [];
  const send = async options => responses.push(await w.gateway.handle(request(undefined, options)));
  await send({ body: Buffer.from(`{"${canary}":`) });
  await send({ headers: { "user-agent": canary, "x-forwarded-for": canary, "cf-ray": canary }, body: Buffer.from(JSON.stringify(rpc(canary, "ping"))), session: a.session, version: a.version, bearer: secretBearer });
  await send({ headers: { origin: "https://" + canary + ".invalid" } });
  await send({ headers: { cookie: canary } });
  await send({ bearer: "aot_" + canary + "y".repeat(43 - canary.length), body: Buffer.from(JSON.stringify(rpc(1, "ping"))) });
  await send({ path: "/" + canary });
  await send({ session: canary.padEnd(22, "z"), version: a.version, bearer: secretBearer, body: Buffer.from(JSON.stringify(rpc(1, "ping"))) });
  w.fake.failWith = Object.assign(new Error(canary), { code: "E_" + "X", status: 500, detail: canary });
  responses.push(await a.call(tool(2, "office_task_read", { taskId: canary })));
  await send({ method: "DELETE", session: a.session, version: a.version, bearer: secretBearer });
  const text = JSON.stringify(w.logs);
  for (const secret of [canary, a.session, "Bearer"]) assert.ok(!text.includes(secret), secret);
  for (const entry of w.logs) assert.deepEqual(Object.keys(entry), ["request", "status", "reason"]);
  for (const response of responses) {
    // A ping reply echoes its own id only; everything else stays out of the body and headers.
    const visible = JSON.stringify({ ...response, body: response.body?.replace(`"id":"${canary}"`, "") });
    assert.ok(!visible.includes(canary), visible.slice(0, 120));
  }
});

test("the tool table matches the existing five task tools", async () => {
  const source = await readFile(new URL("../src/portable-office-task-mcp.mjs", import.meta.url), "utf8");
  const existing = [...source.matchAll(/\["(office_[a-z_]+)", "([A-Za-z]+)", "([a-z.:]+)"/g)].map(match => match.slice(1));
  assert.deepEqual(GATEWAY_TOOLS.map(item => [item.name, item.operation, item.scope]), existing);
  assert.equal(existing.length, 5);
});

/** Fake Node request and response objects for the listener. */
function fakeReq({ method = "POST", url = "/mcp", headers, chunks, stall = false }) {
  // A stalled stream sends its chunks and then never ends.
  const stream = stall ? new Readable({ read() {} }) : Readable.from(chunks ?? []);
  if (stall) for (const chunk of chunks ?? []) stream.push(chunk);
  return Object.assign(stream, { method, url, rawHeaders: headers.flat() });
}
function fakeRes() {
  const res = { status: 0, headers: null, body: undefined, ended: null };
  res.ended = new Promise(resolve => {
    res.writeHead = (status, headers) => { res.status = status; res.headers = headers; };
    res.end = body => { res.body = body; resolve(); };
  });
  return res;
}
const rawHeaders = (body, extra = []) => [["Host", HOST], ["Authorization", "Bearer " + BEARERS.claude],
  ["Content-Type", "application/json"], ["Accept", "application/json, text/event-stream"], ["Content-Length", String(body.length)],
  ["Connection", "keep-alive"], ...extra];

test("the Node listener bounds the body, header count and duplicates, and never listens", async () => {
  const w = world();
  const refusals = [];
  const listener = createGatewayNodeListener(w.gateway, { maxBodyBytes: LIMITS.maxBodyBytes, bodyTimeoutMs: 50,
    maxHeaderCount: 16, log: entry => refusals.push(entry) });
  const run = async options => {
    const res = fakeRes();
    await listener(fakeReq(options), res);
    await res.ended;
    return res;
  };
  const body = Buffer.from(JSON.stringify(rpc(1, "initialize", initParams())));
  const ok = await run({ headers: rawHeaders(body), chunks: [body.subarray(0, 10), body.subarray(10)] });
  assert.equal(ok.status, 200);
  assert.match(ok.headers["mcp-session-id"], /^[A-Za-z0-9_-]{22}$/);
  const cases = [
    [{ headers: rawHeaders(body, [["Transfer-Encoding", "chunked"]]), chunks: [body] }, 411],
    [{ headers: rawHeaders(body).filter(([name]) => name !== "Content-Length"), chunks: [body] }, 411],
    [{ headers: rawHeaders(Buffer.alloc(LIMITS.maxBodyBytes + 1)), chunks: [body] }, 413],
    [{ headers: rawHeaders(body), chunks: [body, Buffer.from(" ")] }, 400],
    [{ headers: rawHeaders(Buffer.alloc(body.length + 5)), chunks: [body] }, 400],
    [{ headers: rawHeaders(body), stall: true }, 408],
    // More than declared is refused as it arrives, not after the sender stops.
    [{ headers: rawHeaders(body), chunks: [body, Buffer.alloc(1024, 0x20)], stall: true }, 400],
    [{ headers: rawHeaders(body, [["Authorization", "Bearer " + BEARERS.dot]]), chunks: [body] }, 400],
    [{ headers: rawHeaders(body, [["Mcp-Session-Id", "a"], ["mcp-session-id", "b"]]), chunks: [body] }, 400],
    [{ headers: rawHeaders(body, Array.from({ length: 11 }, (_, i) => ["X-Pad-" + i, "1"])), chunks: [body] }, 400],
    [{ method: "GET", headers: rawHeaders(Buffer.alloc(0)) }, 405],
    [{ url: "/mcp?debug=1", headers: rawHeaders(body), chunks: [body] }, 404],
  ];
  for (const [options, status] of cases) assert.equal((await run(options)).status, status, JSON.stringify(options.headers.at(-1)));
  assert.deepEqual(refusals, ["body", "body", "body", "headers", "headers", "headers"].map(reason => ({ status: 400, reason })));
  for (const change of [{ maxBodyBytes: 0 }, { maxBodyBytes: GATEWAY_LIMIT_BOUNDS.maxBodyBytes + 1 }, { bodyTimeoutMs: 0 },
    { maxHeaderCount: 65 }]) {
    assert.throws(() => createGatewayNodeListener(w.gateway, { maxBodyBytes: 10, bodyTimeoutMs: 10, maxHeaderCount: 10, ...change }),
      TypeError);
  }
  assert.throws(() => createGatewayNodeListener({}, { maxBodyBytes: 10, bodyTimeoutMs: 10, maxHeaderCount: 10 }), TypeError);
});

const until = async condition => {
  for (let i = 0; i < 200 && !condition(); i++) await turn();
  assert.ok(condition(), "Condition was not reached");
};

test("a kill switch engaged while a gate call is pending fails closed", async () => {
  // 1. initialize: the pending inspection succeeds after the switch is engaged.
  let w = world();
  w.fake.defer = name => name === "inspect";
  const init = w.gateway.handle(request(rpc(1, "initialize", initParams())));
  await until(() => w.fake.waiting.length === 1);
  w.state.engaged = true;
  w.fake.waiting.shift().resolve();
  const refused = await init;
  assert.deepEqual([refused.status, refused.headers["mcp-session-id"], w.gateway.sessionCount()], [503, undefined, 0]);
  assert.equal(w.logs.at(-1).reason, "off_during_call");
  // A failing inspection is still 503, and is not counted as a failed authentication.
  w.state.engaged = false;
  w.fake.creds.delete(BEARERS.grok);
  const failing = w.gateway.handle(request(rpc(1, "initialize", initParams()), { bearer: BEARERS.grok }));
  await until(() => w.fake.waiting.length === 1);
  w.state.engaged = true;
  w.fake.waiting.shift().resolve();
  assert.equal((await failing).status, 503);
  assert.deepEqual(w.gateway.stats(), { sessions: 0, pending: 0, unknownInFlight: 0, windows: 2 });

  // 2. A tool write whose inspection is pending never reaches the operation.
  w = world();
  let a = await open(w.gateway);
  w.fake.defer = name => name === "inspect";
  const write = a.call(tool(2, "office_task_write", ARGS.office_task_write));
  await until(() => w.fake.waiting.length === 1);
  w.state.engaged = true;
  w.fake.waiting.shift().resolve();
  assert.equal((await write).status, 503);
  assert.deepEqual([w.fake.ops(), w.fake.effects, w.gateway.sessionCount()], [[], [], 0]);

  // 3. A pending operation's answer is withheld; its effect may already stand.
  w = world();
  a = await open(w.gateway);
  w.fake.defer = name => name === "write";
  const pendingWrite = a.call(tool(2, "office_task_write", ARGS.office_task_write));
  await until(() => w.fake.waiting.length === 1);
  w.state.engaged = true;
  w.fake.waiting.shift().resolve();
  const withheld = await pendingWrite;
  assert.deepEqual([withheld.status, json(withheld)], [503, { error: "Outcome unknown" }]);
  assert.ok(!withheld.body.includes("ok"));
  assert.deepEqual(w.fake.effects, ["write"]);
  assert.equal(w.gateway.sessionCount(), 0);
  // A gate error during the switch is withheld too.
  w = world();
  a = await open(w.gateway);
  w.fake.defer = name => name === "readTask";
  w.fake.failWith = Object.assign(new Error("x"), { code: "E_NOT_FOUND", status: 404 });
  const failed = a.call(tool(3, "office_task_read", ARGS.office_task_read));
  await until(() => w.fake.waiting.length === 1);
  w.state.engaged = true;
  w.fake.waiting.shift().resolve();
  assert.deepEqual([(await failed).status, json(await failed)], [503, { error: "Outcome unknown" }]);
});

test("concurrent unknown credentials share the failed-authentication budget", async () => {
  const w = world();
  const live = await open(w.gateway, BEARERS.dot);
  const inspected = () => w.fake.calls.filter(([name]) => name === "inspect").length;
  const before = inspected();
  // Unknown credentials wait at the gate; the live session does not.
  w.fake.defer = (name, bearer) => name === "inspect" && bearer !== BEARERS.dot;
  const stranger = n => "aot_" + String(n).padStart(43, "u");
  const flood = Array.from({ length: 20 }, (_, i) => w.gateway.handle(request(rpc(1, "initialize", initParams()),
    { bearer: stranger(i) })));
  await until(() => w.fake.waiting.length === LIMITS.failedAuthPerMinute);
  await turn();
  assert.equal(inspected() - before, LIMITS.failedAuthPerMinute);
  assert.deepEqual(w.gateway.stats(), { sessions: 1, pending: 5, unknownInFlight: 5, windows: 6 });
  // The live session is served while the budget is held.
  assert.equal((await live.call(rpc(2, "ping"))).status, 200);
  // A valid credential without a session is unknown too, so it waits its turn.
  assert.equal((await w.gateway.handle(request(rpc(1, "initialize", initParams()), { bearer: BEARERS.grok }))).status, 429);
  for (const waiting of w.fake.waiting.splice(0)) waiting.resolve();
  const statuses = (await Promise.all(flood)).map(response => response.status);
  assert.deepEqual([statuses.filter(s => s === 401).length, statuses.filter(s => s === 429).length], [5, 15]);
  assert.equal(inspected() - before, LIMITS.failedAuthPerMinute + 1);
  assert.deepEqual(w.gateway.stats(), { sessions: 1, pending: 0, unknownInFlight: 0, windows: 6 });
  // The budget is spent for this minute: more unknown credentials are refused without the gate or a window entry.
  for (let i = 20; i < 40; i++) {
    assert.equal((await w.gateway.handle(request(rpc(1, "ping"), { bearer: stranger(i) }))).status, 429);
  }
  assert.equal(inspected() - before, LIMITS.failedAuthPerMinute + 1);
  assert.equal(w.gateway.stats().windows, 6);
  assert.equal((await live.call(rpc(3, "ping"))).status, 200);
  // A new minute gives a new budget; a successful inspection gives its slot back at once.
  w.clock.advance(MINUTE);
  w.fake.defer = null;
  const g = await open(w.gateway, BEARERS.grok);
  assert.equal((await g.call(rpc(2, "ping"))).status, 200);
  assert.equal(w.gateway.stats().unknownInFlight, 0);
});

test("each credential's requests in flight are bounded", async () => {
  const w = world();
  const a = await open(w.gateway);
  const d = await open(w.gateway, BEARERS.dot);
  w.fake.defer = (name, bearer) => name === "readTask" && bearer === BEARERS.claude;
  const held = Array.from({ length: LIMITS.maxPendingPerCredential }, (_, i) =>
    a.call(tool(10 + i, "office_task_read", ARGS.office_task_read)));
  await until(() => w.fake.waiting.length === LIMITS.maxPendingPerCredential);
  const extra = await a.call(tool(20, "office_task_read", ARGS.office_task_read));
  assert.deepEqual([extra.status, w.logs.at(-1).reason], [429, "pending"]);
  // Another seat is not held up.
  assert.equal(JSON.parse(json(await d.call(tool(21, "office_task_read", ARGS.office_task_read))).result.content[0].text).seat, "dot");
  assert.equal(w.gateway.stats().pending, LIMITS.maxPendingPerCredential);
  for (const waiting of w.fake.waiting.splice(0)) waiting.resolve();
  assert.deepEqual((await Promise.all(held)).map(response => response.status), [200, 200, 200]);
  assert.equal(w.gateway.stats().pending, 0);
  w.fake.defer = null;
  assert.equal((await a.call(tool(22, "office_task_read", ARGS.office_task_read))).status, 200);
});

test("a timeout aborts the gate's signal but undoes nothing and never retries", async () => {
  const w = world();
  const a = await open(w.gateway);
  assert.ok(w.fake.signals.every(signal => signal instanceof AbortSignal && !signal.aborted));
  w.fake.defer = name => name === "write";
  const calls = w.fake.ops().length;
  const pending = a.call(tool(2, "office_task_write", ARGS.office_task_write));
  await until(() => w.fake.waiting.length === 1 && w.clock.pending() === 1);
  const [waiting] = w.fake.waiting.splice(0);
  w.clock.advance(LIMITS.callTimeoutMs);
  const response = await pending;
  assert.deepEqual([response.status, json(response)], [504, { error: "Outcome unknown" }]);
  assert.equal(waiting.signal.aborted, true);
  // The gate finishes anyway: the effect stands and the gateway does not call again.
  waiting.resolve();
  await until(() => w.fake.effects.length === 1);
  await turn();
  assert.equal(w.fake.ops().length, calls + 1);
  // Recovery is the client's: the same request again, answered by the idempotent task model.
  w.fake.defer = null;
  const retry = await a.call(tool(3, "office_task_write", ARGS.office_task_write));
  assert.equal(retry.status, 200);
  assert.deepEqual(w.fake.ops().slice(calls).map(([name, input]) => [name, input.eventId]), [["write", "e1"], ["write", "e1"]]);
  assert.equal(w.gateway.stats().pending, 0);
});

test("the per-credential rate map stays bounded even for many valid credentials", async () => {
  const w = world();
  const valid = Array.from({ length: 12 }, (_, i) => "aot_" + String(i).padStart(43, "v"));
  for (const bearer of valid) w.fake.creds.set(bearer, { seat: "grok", scopes: ALL });
  const bound = LIMITS.failedAuthPerMinute + LIMITS.maxSessions;
  // Each inspection succeeds, so no failure is counted; only the map bound stops new entries.
  for (const [i, bearer] of valid.entries()) {
    const response = await w.gateway.handle(request(rpc(1, "ping"), { bearer }));
    assert.equal(response.status, i < bound ? 400 : 429, String(i));
  }
  assert.equal(w.gateway.stats().windows, bound);
  w.clock.advance(MINUTE);
  assert.equal((await w.gateway.handle(request(rpc(1, "ping"), { bearer: valid.at(-1) }))).status, 400);
  assert.equal(w.gateway.stats().windows, 1);
});

test("N3 triage tools: absent by default, listed only to Dot with triageTools on, input shape-checked before core", async () => {
  const build = triageTools => {
    const clock = fakeClock(), fake = fakeGate();
    for (const op of ["triageList", "triageDecide"]) {
      fake.gate[op] = async (bearer, input) => { fake.calls.push([op, input]); return { op }; };
    }
    const gateway = createOfficeMcpGateway({ enabled: true, killSwitch: () => false, gate: fake.gate, allowedHost: HOST, bearerPattern: PATTERN,
      limits: LIMITS, now: clock.now, sleep: clock.sleep, ...(triageTools === undefined ? {} : { triageTools }) });
    return { gateway, fake };
  };
  const names = async (gateway, bearer) => json(await (await open(gateway, bearer)).call(rpc(9, "tools/list"))).result.tools.map(t => t.name);
  const off = build(undefined);
  assert.deepEqual(await names(off.gateway, BEARERS.dot), GATEWAY_TOOLS.map(t => t.name), "default off");
  const on = build(true);
  assert.deepEqual(await names(on.gateway, BEARERS.dot), [...GATEWAY_TOOLS, ...TRIAGE_TOOLS].map(t => t.name));
  assert.deepEqual(await names(on.gateway, BEARERS.claude), GATEWAY_TOOLS.map(t => t.name), "a lead never sees them");
  const lead = await open(on.gateway, BEARERS.grok);
  assert.equal(json(await lead.call(tool(3, "office_task_requests_pending", {}))).error.message, "Unknown tool");
  const dot = await open(on.gateway, BEARERS.dot);
  const id = "0b6e2f7a-1c3d-4e5f-8a9b-0c1d2e3f4a5b";
  assert.equal(json(await dot.call(tool(4, "office_task_requests_pending", {}))).result.isError, undefined);
  const decide = args => dot.call(tool(5, "office_task_request_decide", args)).then(json);
  assert.equal((await decide({ requestId: id, decision: "decline", reason: "Not now" })).result.isError, undefined);
  for (const bad of [{ requestId: "x", decision: "decline", reason: "r" }, { requestId: id, decision: "assign" },
    { requestId: id, decision: "accept", tasks: [], owner: "o" }, { requestId: id, decision: "decline" }]) {
    assert.equal((await decide(bad)).result.isError, true, JSON.stringify(bad));
  }
  assert.deepEqual(on.fake.calls.filter(([name]) => name.startsWith("triage")).map(([name]) => name), ["triageList", "triageDecide"],
    "refused inputs never reach core");
  assert.throws(() => createOfficeMcpGateway({ enabled: true, killSwitch: () => false, gate: fakeGate().gate, allowedHost: HOST,
    bearerPattern: PATTERN, limits: LIMITS, now: Date.now, sleep: async () => {}, triageTools: true }), TypeError, "a gate without triage ops");
  assert.throws(() => build("yes"), TypeError);
});

test("N7 meeting tools: absent by default, open and decide listed only to Dot, shape-checked, an unknown write outcome is 504", async () => {
  const build = (meetingTools, { triageTools } = {}) => {
    const clock = fakeClock(), fake = fakeGate();
    for (const op of ["meetingOpen", "meetingRead", "meetingContribute", "meetingDecide"]) {
      fake.gate[op] = async (bearer, input) => {
        fake.calls.push([op, input]);
        if (fake.unknown === op) throw Object.assign(new Error("E_GATE_TIMEOUT"), { code: "E_GATE_TIMEOUT", status: 504 });
        return { op, authorityStatus: "stale" };
      };
    }
    for (const op of ["triageList", "triageDecide"]) fake.gate[op] = async () => ({ op });
    const gateway = createOfficeMcpGateway({ enabled: true, killSwitch: () => false, gate: fake.gate, allowedHost: HOST, bearerPattern: PATTERN,
      limits: LIMITS, now: clock.now, sleep: clock.sleep, ...(meetingTools === undefined ? {} : { meetingTools }),
      ...(triageTools === undefined ? {} : { triageTools }) });
    return { gateway, fake };
  };
  const names = async (gateway, bearer) => json(await (await open(gateway, bearer)).call(rpc(9, "tools/list"))).result.tools.map(t => t.name);
  assert.deepEqual(await names(build(undefined).gateway, BEARERS.dot), GATEWAY_TOOLS.map(t => t.name), "default off");
  assert.deepEqual(await names(build(false).gateway, BEARERS.dot), GATEWAY_TOOLS.map(t => t.name));
  const on = build(true);
  assert.deepEqual(await names(on.gateway, BEARERS.dot), [...GATEWAY_TOOLS, ...MEETING_GATEWAY_TOOLS].map(t => t.name));
  assert.deepEqual(await names(on.gateway, BEARERS.claude), [...GATEWAY_TOOLS.map(t => t.name), "office_meeting_read", "office_meeting_contribute"]);
  assert.deepEqual(await names(build(true, { triageTools: true }).gateway, BEARERS.dot),
    [...GATEWAY_TOOLS, ...TRIAGE_TOOLS, ...MEETING_GATEWAY_TOOLS].map(t => t.name));
  for (const item of MEETING_GATEWAY_TOOLS) assert.ok(ALL.includes(item.scope), "an existing scope");
  const id = "0b6e2f7a-1c3d-4e5f-8a9b-0c1d2e3f4a5b";
  const lead = await open(on.gateway, BEARERS.grok);
  assert.equal(json(await lead.call(tool(3, "office_meeting_decide", { requestId: id, summary: "s", evidence: [], workstreams: [] }))).error.message,
    "Unknown tool", "a lead cannot call a Dot-only tool");
  const read = json(await lead.call(tool(4, "office_meeting_read", { requestId: id })));
  assert.deepEqual(JSON.parse(read.result.content[0].text), { op: "meetingRead", authorityStatus: "stale" }, "passed through as core gave it");
  for (const bad of [{ requestId: id, seat: "dot" }, { requestId: "x" }, {}]) {
    assert.equal(json(await lead.call(tool(5, "office_meeting_read", bad))).result.isError, true, JSON.stringify(bad));
  }
  assert.equal(on.fake.calls.filter(([name]) => name.startsWith("meeting")).length, 1, "refused inputs never reach core");
  on.fake.unknown = "meetingContribute";
  const unknown = await lead.call(tool(6, "office_meeting_contribute", { requestId: id, phase: "proposal", content: {} }));
  assert.equal(unknown.status, 504);
  assert.throws(() => createOfficeMcpGateway({ enabled: true, killSwitch: () => false, gate: fakeGate().gate, allowedHost: HOST,
    bearerPattern: PATTERN, limits: LIMITS, now: Date.now, sleep: async () => {}, meetingTools: true }), TypeError, "a gate without meeting ops");
  assert.throws(() => build("yes"), TypeError);
});

test("N7-A3 dispatch tool: only with meeting and triage tools and its own switch, listed to Dot only, tasks shape-checked", async () => {
  const build = options => {
    const clock = fakeClock(), fake = fakeGate();
    for (const op of ["meetingOpen", "meetingRead", "meetingContribute", "meetingDecide", "meetingDispatch", "triageList", "triageDecide"]) {
      fake.gate[op] = async (bearer, input) => { fake.calls.push([op, input]); return { op }; };
    }
    const gateway = createOfficeMcpGateway({ enabled: true, killSwitch: () => false, gate: fake.gate, allowedHost: HOST, bearerPattern: PATTERN,
      limits: LIMITS, now: clock.now, sleep: clock.sleep, ...options });
    return { gateway, fake };
  };
  const names = async (gateway, bearer) => json(await (await open(gateway, bearer)).call(rpc(9, "tools/list"))).result.tools.map(t => t.name);
  assert.ok(!(await names(build({ meetingTools: true, triageTools: true }).gateway, BEARERS.dot)).includes("office_meeting_dispatch"), "default off");
  for (const options of [{ meetingDispatchTool: true }, { meetingDispatchTool: true, meetingTools: true },
    { meetingDispatchTool: true, triageTools: true }, { meetingDispatchTool: "true", meetingTools: true, triageTools: true }]) {
    assert.throws(() => build(options), TypeError, JSON.stringify(options));
  }
  const on = build({ meetingTools: true, triageTools: true, meetingDispatchTool: true });
  assert.ok((await names(on.gateway, BEARERS.dot)).includes("office_meeting_dispatch"));
  assert.ok(!(await names(on.gateway, BEARERS.claude)).includes("office_meeting_dispatch"), "Dot only");
  assert.equal(MEETING_DISPATCH_GATEWAY_TOOL.scope, "office.task:write");
  assert.doesNotMatch(JSON.stringify(MEETING_DISPATCH_GATEWAY_TOOL.input.schema), /taskId|ordinal|seat"|room|delegate|authority|epoch/);
  const dot = await open(on.gateway, BEARERS.dot);
  const id = "0b6e2f7a-1c3d-4e5f-8a9b-0c1d2e3f4a5b";
  const task = { workstreamId: "ws-1", assignee: "claude", verifier: "grok", title: "T", acceptance: [{ id: "c1", check: "C", evidence: "E" }] };
  for (const bad of [{ requestId: id, tasks: [] }, { requestId: id, tasks: [task, task, task, task] }, { requestId: id, tasks: [{ ...task, taskId: "t" }] },
    { requestId: id, tasks: [{ ...task, ordinal: 1 }] }, { requestId: id, tasks: [task], room: "room-test-a" }, { requestId: "x", tasks: [task] }]) {
    assert.equal(json(await dot.call(tool(4, "office_meeting_dispatch", bad))).result.isError, true, JSON.stringify(bad));
  }
  assert.equal(on.fake.calls.filter(([name]) => name === "meetingDispatch").length, 0, "refused inputs never reach core");
  assert.equal(json(await dot.call(tool(5, "office_meeting_dispatch", { requestId: id, tasks: [task] }))).result.isError, undefined);
  assert.deepEqual(on.fake.calls.filter(([name]) => name === "meetingDispatch"), [["meetingDispatch", { requestId: id, tasks: [task] }]]);
});

test("fixed protocol rejection diagnostics preserve response and validation, never include request data", async () => {
  const w = world();
  const marker = "NOT-TO-BE-LOGGED-FICTIONAL";
  const cases = [
    [{...initParams(), [marker]: marker}, "initialize_params_shape"],
    [{...initParams(), protocolVersion: marker.repeat(3)}, "initialize_params_version"],
    [{...initParams(), capabilities: marker}, "initialize_params_capabilities"],
    [{...initParams(), clientInfo: {name: marker, version:"1", [marker]:marker}}, "initialize_clientinfo_shape"],
    [{...initParams(), clientInfo: {name: 42, version:marker}}, "initialize_clientinfo_name"],
    [{...initParams(), clientInfo: {name:marker, version:marker.repeat(4)}}, "initialize_clientinfo_version"],
  ];
  for (const [params, reason] of cases) {
    const response = await w.gateway.handle(request(rpc(42,"initialize",params)));
    assert.deepEqual(json(response), {jsonrpc:"2.0",id:42,error:{code:-32602,message:"Invalid params"}});
    assert.equal(w.logs.at(-1).reason,reason);
    assert.equal(w.gateway.sessionCount(),0);
  }
  const {call} = await open(w.gateway);
  for (const [method, params, reason, message] of [
    ["tools/list",{cursor:null},"list_params_cursor_null","Invalid params"],
    ["tools/list",{cursor:marker},"list_params_cursor_string","Invalid params"],
    ["tools/list",{cursor:{[marker]:marker}},"list_params_cursor_other","Invalid params"],
    ["tools/list",{[marker]:marker},"list_params_keys","Invalid params"],
    ["ping",{[marker]:marker},"ping_params_keys","Invalid params"],
    ["tools/call",{name:"office_task_read",arguments:{taskId:"t"},[marker]:marker},"tool_params_shape","Unknown tool"],
    ["tools/call",{name:{[marker]:marker}},"tool_name_shape","Unknown tool"],
    ["tools/call",{name:marker,arguments:{}},"tool_unavailable","Unknown tool"],
  ]) {
    assert.deepEqual(json(await call(rpc(42,method,params))), {jsonrpc:"2.0",id:42,error:{code:-32602,message}});
    assert.equal(w.logs.at(-1).reason,reason);
  }
  assert.equal(w.fake.ops().length,0,"rejections cannot call a tool");
  assert.ok(!JSON.stringify(w.logs).includes(marker));
  assert.ok(!JSON.stringify(w.logs).includes(BEARERS.claude));
  assert.ok(json(await call(rpc(43,"tools/list",{}))).result.tools.length>0);
});

test("MCP 2025-11-25 Implementation metadata is bounded and inert; 2025-06-18 remains title-only", async () => {
  for (const protocolVersion of GATEWAY_PROTOCOL_VERSIONS) {
    const w = world();
    const clientInfo = { name: "fixture", version: "1", title: "Fixture title" };
    if (protocolVersion === "2025-11-25") Object.assign(clientInfo, { description: "FIXTURE-PRIVATE-METADATA",
      websiteUrl: "https://fixture.invalid/about", icons: [
        { src: "https://fixture.invalid/icon.png", mimeType: "image/png", sizes: ["48x48", "any"], theme: "dark" },
        { src: "data:image/png;base64,AA==" }
      ] });
    const response = await w.gateway.handle(request(rpc(42,"initialize",{...initParams(),protocolVersion,clientInfo})));
    assert.equal(response.status, 200);
    assert.equal(json(response).result.protocolVersion,protocolVersion);
    assert.deepEqual(json(response).result.capabilities,{tools:{}});
    assert.equal(w.gateway.sessionCount(),1);
    assert.equal(w.fake.ops().length,0);
    assert.doesNotMatch(JSON.stringify(w.logs),/FIXTURE-PRIVATE-METADATA|fixture\.invalid\/icon|data:image/);
  }
});
test("MCP metadata rejects unknown keys, invalid types, unsafe URI schemes and bounded excess", async () => {
  const cases=[
    ["2025-06-18",{description:"not in old schema"}],
    ["2025-11-25",{title:{}}],["2025-11-25",{description:"x".repeat(1025)}],
    ["2025-11-25",{websiteUrl:"file:///fixture"}],["2025-11-25",{websiteUrl:"https://u:p@fixture.invalid"}],
    ["2025-11-25",{icons:[{src:"file:///fixture"}]}],["2025-11-25",{icons:[{src:"data:text/html;base64,AA=="}]}],
    ["2025-11-25",{icons:Array(5).fill({src:"https://fixture.invalid/icon.png"})}],
    ["2025-11-25",{icons:[{src:"https://fixture.invalid/icon.png",theme:"other"}]}],
    ["2025-11-25",{icons:[{src:"https://fixture.invalid/icon.png",sizes:["bogus"]}]}],
    ["2025-11-25",{icons:[{src:"https://fixture.invalid/icon.png",unrecognized:true}]}],
    ["2025-11-25",{icons:[{src:"https://fixture.invalid/icon.png",mimeType:42}]}],
    ["2025-11-25",{unknown:"FIXTURE-PRIVATE-METADATA"}],
  ];
  for(const [protocolVersion,metadata] of cases){
    const w=world();
    const r=await w.gateway.handle(request(rpc(42,"initialize",{...initParams(), protocolVersion, clientInfo:{name:"fixture",version:"1",...metadata}})));
    assert.deepEqual(json(r),{jsonrpc:"2.0",id:42,error:{code:-32602,message:"Invalid params"}},JSON.stringify(metadata));
    assert.equal(w.logs.at(-1).reason,"initialize_clientinfo_shape");
    assert.equal(w.gateway.sessionCount(),0);
    assert.equal(w.fake.ops().length,0);
    assert.doesNotMatch(JSON.stringify(w.logs),/FIXTURE-PRIVATE-METADATA|file:\/\/|data:image/);
  }
});
