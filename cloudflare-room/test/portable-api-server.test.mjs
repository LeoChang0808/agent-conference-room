import assert from "node:assert/strict";
import { request } from "node:http";
import test from "node:test";
import { createPortableApiServer } from "../src/portable-api-server.mjs";
import { createRoomTaskGate, createRoomTaskService, createSyntheticRoomContextSource } from "../src/office-room-task-service.mjs";
import { createRoomStoragePort } from "../src/office-room-storage-port.mjs";
import { createMemoryTransactionFixture } from "../src/office-task-model.mjs";

async function fixture(t, options) {
  const server = createPortableApiServer(options);
  t.after(() => server.close());
  const origin = await server.start();
  const call = (path, { method = "GET", headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = request(origin, { path, method, headers, agent: false }, res => {
      res.setEncoding("utf8");
      let data = "";
      res.on("data", chunk => { data += chunk; });
      res.on("error", reject);
      res.on("end", () => {
        resolve({ status: res.statusCode, headers: res.headers, body: data ? JSON.parse(data) : null });
      });
    });
    req.setTimeout(4000, () => req.destroy(new Error("HTTP test timed out")));
    req.on("error", reject);
    req.end(body);
  });
  return { server, origin, call };
}

test("loopback health-only default, exact routes and shutdown", async t => {
  const { origin, call, server } = await fixture(t);
  assert.match(origin, /^http:\/\/127\.0\.0\.1:[1-9][0-9]*$/);
  const health = await call("/healthz");
  assert.equal(health.status, 200);
  assert.deepEqual(health.body, { status: "ok" });
  assert.equal(health.headers["cache-control"], "no-store");
  assert.equal(health.headers["access-control-allow-origin"], undefined);
  assert.equal((await call("/readyz")).status, 503);
  assert.equal((await call("/v1/tasks/write", { method: "POST" })).status, 404);
  assert.equal((await call("/healthz", { method: "HEAD" })).status, 405);
  const wrongMethod = await call("/healthz", { method: "POST" });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.allow, "GET");
  await server.close();
  await server.close();
  await assert.rejects(call("/healthz"), { code: "ECONNREFUSED" });
});

test("closing during startup does not leave a listener", async () => {
  const server = createPortableApiServer();
  const started = server.start();
  const closed = server.close();
  const [origin] = await Promise.all([started, closed]);
  await assert.rejects(fetch(origin + "/healthz"), TypeError);
  await assert.rejects(server.start(), /already started or closed/);
});

test("readiness requires explicit success and bounds a stuck schema probe", async t => {
  let mode = "false", calls = 0, signal;
  const { call } = await fixture(t, {
    isLive: () => mode !== "unhealthy",
    readinessTimeoutMs: 50,
    probeReadiness(options) {
      calls++;
      signal = options.signal;
      if (mode === "throw") throw new Error("synthetic DB credentials and schema detail");
      if (mode === "pending") return new Promise(() => {});
      return mode === "ready";
    },
  });
  assert.equal((await call("/readyz")).status, 503);
  mode = "throw";
  assert.deepEqual((await call("/readyz")).body, { status: "unavailable" });
  mode = "ready";
  assert.equal((await call("/readyz")).status, 200);
  mode = "unhealthy";
  assert.equal((await call("/healthz")).status, 503);
  assert.equal((await call("/readyz")).status, 503);
  assert.equal(calls, 3);
  mode = "pending";
  assert.deepEqual((await call("/readyz")).body, { status: "unavailable" });
  assert.equal(signal.aborted, true);
  assert.equal((await call("/readyz")).status, 503);
  assert.equal(calls, 4);
});

test("host, origin and raw request target are exact", async t => {
  const { origin, call } = await fixture(t);
  for (const headers of [{ Host: "localhost" }, { Host: "untrusted.invalid" }, { Origin: "null" },
    { Origin: "https://external.invalid" }, { Origin: [origin, "https://external.invalid"] }]) {
    assert.equal((await call("/healthz", { headers })).status, 403);
  }
  assert.equal((await call("/healthz", { headers: { Origin: origin } })).status, 200);
  for (const path of ["/healthz?x=1", "/healthz/", "//healthz", "/%68ealthz", "/x/../healthz", origin + "/healthz"]) {
    assert.equal((await call(path)).status, 404, path);
  }
});

async function roomFixture(t) {
  const storage = createMemoryTransactionFixture();
  const options = { environment: "test", officeId: "office-syn-a", roomId: "room-syn-a",
    enabled: true, now: () => 1000,
    limits: { maxIdLength: 64, maxTextLength: 400, maxListItems: 8, maxRequestLength: 4000, maxPageSize: 50, maxAuditEntries: 500 },
    openStore: scope => createRoomStoragePort({ ...scope, storage }) };
  const service = createRoomTaskService(options);
  const contexts = createSyntheticRoomContextSource();
  const mapping = new Map();
  for (const seat of ["dot", "claude"]) {
    const principal = await service.putGrant({ grantRef: "grant-syn-" + seat, kind: "agent", seat, expiresAt: 60000 });
    mapping.set("fixture-" + seat, contexts.issue(principal));
    if (seat === "dot") mapping.set("fixture-foreign", contexts.issue({ ...principal, roomId: "room-syn-b" }));
  }
  const http = await fixture(t, { syntheticEnabled: true, roomGate: createRoomTaskGate({ ...options, contexts }),
    resolveContext: selector => mapping.get(selector), probeReadiness: () => true });
  return { ...http, storage, post(path, input, selector = "fixture-dot", overrides = {}) {
    return http.call(path, { method: "POST", body: JSON.stringify(input), ...overrides,
      headers: { Authorization: selector, "Content-Type": "application/json", ...overrides.headers } });
  } };
}

const input = { schema: "ai-office.write.v1", synthetic: true, taskId: "t", attempt: 1, eventId: "e0",
  expectedVersion: 0, type: "task.created",
  payload: { title: "Local task", assignee: "claude", acceptance: [{ id: "c", check: "inspect", evidence: "rows" }], dependsOn: [] } };

test("five gate operations use server-owned context and preserve domain replay", async t => {
  const { post, storage } = await roomFixture(t);
  const write = "/v1/tasks/write";
  const created = await post(write, input);
  assert.equal(created.status, 200);
  assert.equal(created.body.event.seq, 1);
  const afterWrite = storage.snapshot();
  const replay = await post(write, input);
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, created.body);
  assert.deepEqual(storage.snapshot(), afterWrite);
  const changed = await post(write, { ...input, payload: { ...input.payload, title: "Changed" } });
  assert.equal(changed.status, 409);
  assert.deepEqual(changed.body, { error: "conflict" });
  assert.equal((await post("/v1/tasks/read", { taskId: "t" })).body.title, "Local task");
  assert.deepEqual((await post("/v1/events/read", { taskId: "t", attempt: 1, eventId: "e0" })).body, created.body.event);
  const inbox = await post("/v1/inbox/read", { cursor: null, limit: 10 }, "fixture-claude");
  assert.equal(inbox.status, 200);
  const { ackCursor } = inbox.body.items[0];
  assert.equal((await post("/v1/inbox/ack", { ackCursor }, "fixture-claude")).body.advanced, true);
  assert.equal((await post("/v1/inbox/ack", { ackCursor }, "fixture-claude")).body.advanced, false);
});

test("invalid credentials, scope and bodies never mutate the room", async t => {
  const { call, post, storage } = await roomFixture(t);
  const before = storage.snapshot();
  const write = "/v1/tasks/write";
  assert.equal((await call(write, { method: "POST" })).status, 401);
  assert.equal((await post(write, input, "unknown")).status, 401);
  assert.equal((await post(write, input, ["fixture-dot", "fixture-foreign"])).status, 401);
  assert.equal((await post(write, input, "fixture-foreign")).status, 403);
  for (const field of ["roomId", "officeId", "environment", "principal", "grantRef", "context"]) {
    assert.equal((await post(write, { ...input, [field]: "forged" })).status, 400, field);
  }
  assert.equal((await post(write, input, "fixture-dot", { headers: { "Content-Type": "text/plain" } })).status, 415);
  assert.equal((await post(write, input, "fixture-dot", { headers: { "Content-Encoding": "gzip" } })).status, 415);
  for (const body of ["{", "null", "[]", Buffer.from([0xff])]) {
    assert.equal((await post(write, input, "fixture-dot", { body })).status, 400);
  }
  const huge = "x".repeat(16385);
  for (const headers of [{ "Content-Length": Buffer.byteLength(huge) }, { "Transfer-Encoding": "chunked" }]) {
    assert.equal((await post(write, input, "fixture-dot", { body: huge, headers })).status, 413);
  }
  assert.equal((await call(write)).status, 405);
  assert.equal((await post("/v1/tasks/../tasks/write", input)).status, 404);
  assert.deepEqual(storage.snapshot(), before);
});

test("synthetic routes require all injected dependencies and sanitize failures", async t => {
  assert.throws(() => createPortableApiServer({ syntheticEnabled: true }), TypeError);
  assert.throws(() => createPortableApiServer({ syntheticEnabled: true, resolveContext() {} }), TypeError);
  const reject = () => { throw new Error("private driver error and secret"); };
  const methods = Object.fromEntries(["write", "readTask", "readEvent", "readInbox", "ackInbox"].map(name => [name, reject]));
  const { call } = await fixture(t, { syntheticEnabled: true, roomGate: methods, resolveContext: () => ({}) });
  const failed = await call("/v1/tasks/read", { method: "POST", body: JSON.stringify({ taskId: "t" }),
    headers: { Authorization: "fixture", "Content-Type": "application/json; charset=utf-8" } });
  assert.equal(failed.status, 500);
  assert.deepEqual(failed.body, { error: "internal_error" });
});
