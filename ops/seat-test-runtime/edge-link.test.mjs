// Package M offline fixture: the edge-only core link. Core (the P1 real-seat Test room, events runtime and synthetic
// callback, all in memory) listens on a second Unix socket in a temporary directory; the edge side is only the two
// signed clients over that socket. No TCP port, no network, fictional bearers and keys only.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, chown, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CORE_SEAT_GATE_PATH } from "../../cloudflare-room/src/office-core-seat-gate.mjs";
import { createCoreSeatGateClient } from "../../cloudflare-room/src/office-core-seat-gate-client.mjs";
import { createServiceIdentity } from "../../cloudflare-room/src/office-core-service-identity.mjs";
import { EDGE_LINK_HOST, edgeLinkIdentity, newEdgeLinkKeyText, parseEdgeLinkKey } from "../../cloudflare-room/src/office-edge-link-key.mjs";
import { createOfficeMcpGateway } from "../../cloudflare-room/src/office-mcp-gateway.mjs";
import { CORE_EVENTS_PATH } from "../../cloudflare-room/src/office-mcp-events-core.mjs";
import { createCoreEventsClient } from "../../cloudflare-room/src/office-mcp-events-core-client.mjs";
import { createOfficeMcpEventsRuntime } from "../../cloudflare-room/src/office-mcp-events-runtime.mjs";
import { createMemoryEventsBackend } from "../../cloudflare-room/src/office-mcp-events-store.mjs";
import { createSyntheticCallback } from "../../cloudflare-room/src/office-mcp-events-synthetic-callback.mjs";
import { DELIVERY_LIMITS } from "../../cloudflare-room/test/contracts/mcp-events-delivery-cases.mjs";
import { EVENT_LIMITS, GATEWAY_LIMITS, HOST, TENANT, driver, seats, secret, session, sleep }
  from "../../cloudflare-room/test/contracts/mcp-events-integration-world.mjs";
import { ROOM, setup } from "../../cloudflare-room/test/contracts/room-seat-authority-cases.mjs";
import { edgeLinkPaths, edgeLinkSettings, probeSocket, startEdgeLink } from "./edge-link.mjs";

const ROOT = process.getuid() === 0;
// As root the edge group is a made-up one and core chowns the socket into it; otherwise the test user's own group
// stands in for the edge group, and core's own group is a made-up one (core's group may never be the edge group).
const EDGE_GID = ROOT ? 64532 : process.getgid();
const IDS = ROOT ? { uid: 0, gid: 0 } : { uid: process.getuid(), gid: 2147480000 };
const BINDING = { tenant: TENANT, officeId: ROOM.officeId, roomId: ROOM.roomId };
const CALLBACK_HOST = "dot-callback.office-synthetic.net";
const CALLBACK = `https://${CALLBACK_HOST}/hooks/office`;
const realSleep = (ms, signal) => new Promise(resolve => {
  if (signal?.aborted) return resolve();
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});

async function files({ keyText = newEdgeLinkKeyText(BINDING), linkSecret = randomBytes(32) } = {}) {
  const root = await mkdtemp(join(tmpdir(), "m-edge-link-"));
  await chmod(root, 0o755);
  const paths = edgeLinkPaths(root);
  await mkdir(paths.dir);
  if (ROOT) await chown(paths.dir, 0, EDGE_GID);
  await chmod(paths.dir, 0o2710);
  await mkdir(join(root, "secrets/edge-link"), { recursive: true, mode: 0o700 });
  await writeFile(paths.key, keyText, { mode: 0o600 });
  await mkdir(join(root, "secrets/link"), { recursive: true, mode: 0o700 });
  const linkKeyPath = join(root, "secrets/link/key.json");
  await writeFile(linkKeyPath, JSON.stringify({ keyId: "svc-seat-test-0a0b0c0d", secret: linkSecret.toString("base64url") }), { mode: 0o600 });
  await mkdir(join(root, "link"), { mode: 0o700 });
  return { root, paths, linkKeyPath, linkSocket: join(root, "link/core.sock"), keyText, cleanup: () => rm(root, { recursive: true, force: true }) };
}

async function world({ events = true, routeWrap = route => route, keyText } = {}) {
  const room = await setup(driver);
  const f = await files({ keyText });
  const switches = { core: false };
  const now = () => room.clock.value;
  const callback = createSyntheticCallback({ hosts: [CALLBACK_HOST] });
  const runtime = events ? createOfficeMcpEventsRuntime({ enabled: true, killSwitch: () => false, tenant: TENANT, ...ROOM,
    openStore: room.openStore, checkpoint: room.checkpoint, eventsBackend: createMemoryEventsBackend(), sealingKey: randomBytes(32),
    transport: callback.transport, resolve: callback.resolve,
    limits: { events: EVENT_LIMITS, delivery: DELIVERY_LIMITS, batchSize: 10, intervalMs: 60000 }, now, sleep }) : null;
  const log = [];
  const core = await startEdgeLink({ settings: { gid: EDGE_GID, tenant: TENANT }, paths: f.paths, linkSocket: f.linkSocket,
    linkSecret: f.linkKeyPath, room: ROOM, eventsTenant: events ? TENANT : null, openStore: room.openStore, checkpoint: room.checkpoint,
    eventsRoute: runtime ? routeWrap(runtime.route) : null, killSwitch: () => switches.core, now, sleep: realSleep,
    log: entry => log.push(entry), ids: IDS });
  // The edge side: the key's own identity, two signed clients, a transport that only ever dials the socket.
  const identity = edgeLinkIdentity(parseEdgeLinkKey(f.keyText), BINDING);
  const dialed = [];
  const transport = (options, done) => {
    const { hostname, port, ...rest } = options;
    dialed.push(f.paths.socket);
    return request({ ...rest, socketPath: f.paths.socket, agent: false, setHost: false }, done);
  };
  const gate = createCoreSeatGateClient({ enabled: true, baseUrl: "http://" + EDGE_LINK_HOST, identity,
    limits: { timeoutMs: 10000, maxOutstanding: 8, maxResponseBytes: 65536 }, now, transport });
  const eventsClient = createCoreEventsClient({ enabled: true, baseUrl: "http://" + EDGE_LINK_HOST, identity,
    limits: { timeoutMs: 10000, maxOutstanding: 4, maxResponseBytes: 65536 }, now, transport });
  const gateway = createOfficeMcpGateway({ enabled: true, killSwitch: () => false, gate, allowedHost: HOST,
    bearerPattern: /^aot_[A-Za-z0-9_-]{43}$/, limits: GATEWAY_LIMITS, now, sleep: realSleep, events: eventsClient });
  return { room, f, core, switches, identity, gate, gateway, dialed, log, callback,
    async close() { await core.close(); await room.cleanup(); await f.cleanup(); } };
}

/** A raw request over the edge socket, signed by `identity` (or not at all). */
function raw(w, payload, { identity = w.identity, path = CORE_SEAT_GATE_PATH, host = EDGE_LINK_HOST, nonce = randomBytes(16).toString("hex"),
  time = w.room.clock.value, body } = {}) {
  const bytes = body ?? Buffer.from(JSON.stringify(payload));
  const headers = { host, "content-type": "application/json", "content-length": String(bytes.length),
    "x-office-service-key": identity.keyId, "x-office-service-time": String(time), "x-office-service-nonce": nonce,
    "x-office-service-signature": identity.sign({ method: "POST", path, time, nonce, body: bytes }) };
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: w.f.paths.socket, method: "POST", path, headers, agent: false, setHost: false }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(bytes);
  });
}
const subscribe = key => ({ name: "office.completion.ready", arguments: {}, delivery: { mode: "webhook", url: CALLBACK, secret: key }, cursor: null });

test("off unless AI_OFFICE_EDGE_LINK_ENABLED is exactly true, with an explicit edge group and core tenant", () => {
  const on = { AI_OFFICE_EDGE_LINK_ENABLED: "true", AI_OFFICE_EDGE_LINK_GID: "64532", AI_OFFICE_EDGE_LINK_TENANT: TENANT,
    AI_OFFICE_EDGE_LINK_VOLUME: "ai-office-edge-link-test-0a1b2c3d" };
  assert.equal(edgeLinkSettings({}), null);
  assert.equal(edgeLinkSettings({ AI_OFFICE_EVENTS_ENABLED: "true" }), null);
  assert.deepEqual(edgeLinkSettings(on), { gid: 64532, tenant: TENANT, volume: "ai-office-edge-link-test-0a1b2c3d" });
  for (const env of [{ ...on, AI_OFFICE_EDGE_LINK_ENABLED: "1" }, { AI_OFFICE_EDGE_LINK_ENABLED: "TRUE" },
    { AI_OFFICE_EDGE_LINK_GID: "64532" }, { AI_OFFICE_EDGE_LINK_TENANT: TENANT }, { AI_OFFICE_EDGE_LINK_VOLUME: "ai-office-edge-link-test-0a1b2c3d" }]) {
    assert.throws(() => edgeLinkSettings(env), { code: "E_EDGE_LINK_SETTINGS" }, JSON.stringify(env));
  }
  for (const gid of [undefined, "0", "-1", "x", "064532", "99999999999"]) {
    assert.throws(() => edgeLinkSettings({ ...on, AI_OFFICE_EDGE_LINK_GID: gid }), { code: "E_EDGE_LINK_GID" }, String(gid));
  }
  for (const tenant of [undefined, "", "company-a", "tenant-", "Tenant-company-a", "tenant-company a"]) {
    const env = { ...on, AI_OFFICE_EDGE_LINK_TENANT: tenant };
    if (tenant === undefined) delete env.AI_OFFICE_EDGE_LINK_TENANT;
    assert.throws(() => edgeLinkSettings(env), { code: "E_EDGE_LINK_TENANT" }, String(tenant));
  }
  // An explicit deployment volume with its own suffix; never the old fixed global name.
  for (const volume of [undefined, "", "ai-office-edge-link", "ai-office-edge-link-", "ai-office-edge-link-short", "other-0a1b2c3d4e",
    "ai-office-edge-link-UPPER0a1b", "ai-office-edge-link-" + "a".repeat(60)]) {
    const env = { ...on, AI_OFFICE_EDGE_LINK_VOLUME: volume };
    if (volume === undefined) delete env.AI_OFFICE_EDGE_LINK_VOLUME;
    assert.throws(() => edgeLinkSettings(env), { code: "E_EDGE_LINK_VOLUME" }, String(volume));
  }
});

test("the edge side reaches the seat gate and the Dot seat's events over the edge socket only", async () => {
  const w = await world();
  try {
    const info = await stat(w.f.paths.socket);
    assert.ok(info.isSocket());
    assert.equal(info.mode & 0o777, 0o660);
    assert.equal(info.gid, EDGE_GID);
    const bearer = await seats(w.room);
    const dot = await session(w.gateway, bearer.dot);
    const claude = await session(w.gateway, bearer.claude);
    assert.deepEqual(dot.capabilities, { tools: {}, events: {} });
    assert.deepEqual(claude.capabilities, { tools: {} });
    assert.equal((await dot.rpc("events/list")).result.events.length, 1);
    assert.match((await dot.rpc("events/subscribe", subscribe(secret()))).result.id, /^sub_/);
    assert.equal((await claude.rpc("events/subscribe", subscribe(secret()))).error.code, -32601, "core refuses every seat but Dot");
    assert.ok((await dot.call("office_task_read", { taskId: "t-none" })).error, "tools go through the seat gate");
    assert.equal((await w.gate.inspect(bearer.claude)).seat, "claude");
    assert.ok(w.dialed.length > 0 && w.dialed.every(path => path === w.f.paths.socket), "nothing but the socket was dialed");
    assert.ok(w.log.every(entry => !JSON.stringify(entry).includes("aot_")), "core logs carry no bearer");
  } finally { await w.close(); }
});

test("only the edge key for this tenant and room, once, on an allowlisted path and the edge Host", async () => {
  const w = await world();
  try {
    const bearer = await seats(w.room);
    const ok = { operation: "inspect", bearer: bearer.dot };
    assert.equal((await raw(w, ok)).status, 200);
    // The same key file bound to another tenant or room derives another HMAC key: refused as a bad signature.
    const parsed = () => parseEdgeLinkKey(w.f.keyText);
    const elsewhere = key => { const k = parsed(); k.binding = { ...k.binding, ...key }; return edgeLinkIdentity(k, { ...BINDING, ...key }); };
    const coreLink = createServiceIdentity({ keyId: "svc-seat-test-0a0b0c0d", secret: randomBytes(32) });
    const replayed = randomBytes(16).toString("hex");
    assert.equal((await raw(w, ok, { nonce: replayed })).status, 200);
    for (const [options, status, why] of [
      [{ nonce: replayed }, 401, "replay"],
      [{ identity: elsewhere({ tenant: "tenant-company-b" }) }, 401, "another tenant"],
      [{ identity: elsewhere({ roomId: "room-test-b" }) }, 401, "another room"],
      [{ identity: coreLink }, 401, "the core link key"],
      [{ time: w.room.clock.value - 60000 }, 401, "stale"],
      [{ host: "core.link" }, 400, "the core link's Host"],
      [{ path: "/internal/seat-gate/v2" }, 404, "not allowlisted"],
      [{ path: "/internal/other/v1" }, 404, "not allowlisted"],
    ]) assert.equal((await raw(w, ok, options)).status, status, why);
    assert.equal((await raw(w, { ...ok, tenant: "tenant-company-b" })).status, 400, "a request cannot name a tenant");
    w.switches.core = true;
    assert.equal((await raw(w, ok)).status, 503, "the kill switch holds");
  } finally { await w.close(); }
});

for (const events of [false, true]) {
  test(`a request signed for another tenant is refused before the gate and writes nothing (events ${events ? "on" : "off"})`, async () => {
    const w = await world({ events });
    try {
      const bearer = await seats(w.room);
      const other = key => { const k = parseEdgeLinkKey(w.f.keyText); k.binding = { ...k.binding, ...key }; return edgeLinkIdentity(k, { ...BINDING, ...key }); };
      const createTask = { operation: "write", bearer: bearer.dot, input: { schema: "ai-office.write.v1", synthetic: true, taskId: "t-cross",
        attempt: 1, eventId: "c0", expectedVersion: 0, type: "task.created", payload: { title: "Fictional Test task", assignee: "claude",
          acceptance: [{ id: "ok", check: "Check", evidence: "Inline" }], dependsOn: [] } } };
      const before = await w.room.records();
      for (const [options, status, why] of [
        [{ identity: other({ tenant: "tenant-company-b" }) }, 401, "signed for another tenant"],
        [{ identity: other({ tenant: "tenant-company-b", officeId: "office-test-b", roomId: "room-test-b" }) }, 401, "another tenant's room"],
        [{ body: Buffer.from(JSON.stringify({ ...createTask, tenant: "tenant-company-b" })) }, 400, "naming a tenant"],
      ]) assert.equal((await raw(w, createTask, options)).status, status, why);
      if (events) {
        assert.equal((await raw(w, { method: "events/subscribe", bearer: bearer.dot, params: subscribe(secret()) },
          { path: CORE_EVENTS_PATH, identity: other({ tenant: "tenant-company-b" }) })).status, 401);
      }
      assert.deepEqual(await w.room.records(), before, "nothing was written");
      assert.equal(w.callback.stats().verifications, 0, "no subscription challenge either");
      // The same write with this tenant's key goes through, so the refusals above were not a broken write path.
      const done = JSON.parse((await raw(w, createTask)).body);
      assert.ok(done.result, JSON.stringify(done));
      assert.notDeepEqual(await w.room.records(), before);
    } finally { await w.close(); }
  });
}

test("without core events the events path does not exist on the edge link", async () => {
  const w = await world({ events: false });
  try {
    const bearer = await seats(w.room);
    assert.equal((await raw(w, { method: "events/list", bearer: bearer.dot, params: {} }, { path: CORE_EVENTS_PATH })).status, 404);
    assert.equal((await raw(w, { operation: "inspect", bearer: bearer.dot })).status, 200);
  } finally { await w.close(); }
});

test("revocation is decided by core on every call, and events keep their recheck (Dot only)", async () => {
  let recheck;
  const w = await world({ routeWrap: route => ({ capability: route.capability,
    handle: request => { recheck = request.revalidate; return route.handle(request); } }) });
  try {
    const bearer = await seats(w.room);
    const dot = await session(w.gateway, bearer.dot);
    assert.equal((await dot.rpc("events/list")).result.events.length, 1);
    assert.equal((await recheck()).seat, "dot", "the recheck inspects the same bearer again");
    await w.room.operator.revoke({ seat: "dot" });
    await assert.rejects(recheck(), "a revoked bearer fails the recheck");
    const answer = JSON.parse((await raw(w, { operation: "inspect", bearer: bearer.dot })).body);
    assert.equal(answer.refused?.code, "E_UNAUTHENTICATED", JSON.stringify(answer));
    assert.equal((await dot.rpc("events/list")).httpStatus, 401, "the edge's gate call to core refuses the revoked bearer");
    // A Claude bearer never passes the events inspection, first or recheck.
    const claude = JSON.parse((await raw(w, { method: "events/list", bearer: bearer.claude, params: {} }, { path: CORE_EVENTS_PATH })).body);
    assert.deepEqual(claude, { refused: { code: "E_UNAUTHENTICATED", status: 401 } });
  } finally { await w.close(); }
});

test("a missing socket refuses each call; nothing falls back to anything else", async () => {
  const w = await world();
  try {
    const bearer = await seats(w.room);
    assert.equal((await w.gate.inspect(bearer.dot)).seat, "dot");
    await w.core.close();
    await assert.rejects(w.gate.inspect(bearer.dot));
    await rm(w.f.paths.socket, { force: true });
    await assert.rejects(w.gate.inspect(bearer.dot));
    assert.ok(w.dialed.every(path => path === w.f.paths.socket));
  } finally { await w.room.cleanup(); await w.f.cleanup(); }
});

const replaceKey = binding => async f => { await rm(f.paths.key); await writeFile(f.paths.key, newEdgeLinkKeyText(binding), { mode: 0o600 }); };

test("a live edge socket is never replaced; a dead one is, a vanished one is fine, a failed probe fails closed", async () => {
  const w = await world({ events: false });
  try {
    const bearer = await seats(w.room);
    const second = probe => startEdgeLink({ settings: { gid: EDGE_GID, tenant: TENANT }, paths: w.f.paths, linkSocket: w.f.linkSocket,
      linkSecret: w.f.linkKeyPath, room: ROOM, openStore: w.room.openStore, checkpoint: w.room.checkpoint, killSwitch: () => false,
      sleep: realSleep, ids: IDS, ...(probe ? { probe } : {}) }).then(async core => { await core.close(); return "started"; }, error => error.code);
    assert.equal(await second(), "E_SOCKET_IN_USE", "the running core's socket");
    assert.equal((await w.gate.inspect(bearer.dot)).seat, "dot", "and it still serves");
    for (const probe of [async () => { throw Object.assign(new Error("x"), { code: "E_SOCKET_PROBE" }); }, async () => "unknown"]) {
      assert.equal(await second(probe), "E_SOCKET_PROBE", "an unknown probe outcome fails closed");
      assert.ok((await stat(w.f.paths.socket)).isSocket(), "the socket was left alone");
    }
    assert.equal((await w.gate.inspect(bearer.dot)).seat, "dot");
    // A probe that finds the socket gone: nothing to unlink, core listens.
    assert.equal(await second(async path => { await rm(path); return "gone"; }), "started");
  } finally { await w.close(); }
});

test("a dead socket left by an earlier core is replaced", async () => {
  const f = await files();
  const room = await setup(driver);
  try {
    // A socket inode nothing listens on: listen, keep a second name, close (which removes the first), move it back.
    const { createServer: netServer } = await import("node:net");
    const { link, rename } = await import("node:fs/promises");
    const old = netServer();
    await new Promise(resolve => old.listen(f.paths.socket, resolve));
    await link(f.paths.socket, f.paths.socket + ".kept");
    await new Promise(resolve => old.close(resolve));
    await rename(f.paths.socket + ".kept", f.paths.socket);
    assert.equal(await probeSocket(f.paths.socket), "dead");
    const core = await startEdgeLink({ settings: { gid: EDGE_GID, tenant: TENANT }, paths: f.paths, linkSocket: f.linkSocket,
      linkSecret: f.linkKeyPath, room: ROOM, openStore: room.openStore, checkpoint: room.checkpoint, killSwitch: () => false,
      sleep: realSleep, ids: IDS });
    assert.equal(await probeSocket(f.paths.socket), "live");
    await core.close();
    assert.equal(await probeSocket(f.paths.socket), "gone");
  } finally { await room.cleanup(); await f.cleanup(); }
});

test("the probe names only ECONNREFUSED dead and ENOENT gone; any other error or no answer fails closed", async () => {
  const { EventEmitter } = await import("node:events");
  const fake = (event, code) => () => {
    const socket = new EventEmitter();
    socket.destroy = () => {};
    if (event) setImmediate(() => socket.emit(event, code ? Object.assign(new Error(code), { code }) : undefined));
    return socket;
  };
  assert.equal(await probeSocket("/x", { dial: fake("connect") }), "live");
  assert.equal(await probeSocket("/x", { dial: fake("error", "ECONNREFUSED") }), "dead");
  assert.equal(await probeSocket("/x", { dial: fake("error", "ENOENT") }), "gone");
  for (const code of ["EACCES", "EPERM", "ENOTSOCK", "ECONNRESET", undefined]) {
    await assert.rejects(probeSocket("/x", { dial: fake("error", code) }), { code: "E_SOCKET_PROBE" }, String(code));
  }
  await assert.rejects(probeSocket("/x", { dial: fake(null), timeoutMs: 20 }), { code: "E_SOCKET_PROBE" }, "no answer");
  await assert.rejects(probeSocket("/x", { dial: () => { throw new Error("x"); } }), { code: "E_SOCKET_PROBE" });
});

test("core refuses to start on an unsafe directory, group, key, tenant or path", async () => {
  const room = await setup(driver);
  const start = (f, overrides = {}) => startEdgeLink({ settings: { gid: EDGE_GID, tenant: TENANT }, paths: f.paths, linkSocket: f.linkSocket,
    linkSecret: f.linkKeyPath, room: ROOM, eventsTenant: null, openStore: room.openStore, checkpoint: room.checkpoint, eventsRoute: null,
    killSwitch: () => false, sleep: realSleep, ids: IDS, ...overrides });
  const cases = [
    ["a group that can list", async f => chmod(f.paths.dir, 0o2750), "E_EDGE_LINK_UNSAFE"],
    ["a group that can write", async f => chmod(f.paths.dir, 0o2770), "E_EDGE_LINK_UNSAFE"],
    ["others can pass", async f => chmod(f.paths.dir, 0o2711), "E_EDGE_LINK_UNSAFE"],
    ["sticky", async f => chmod(f.paths.dir, 0o3710), "E_EDGE_LINK_UNSAFE"],
    ...(ROOT ? [["a directory of another owner", async f => chown(f.paths.dir, 1234, EDGE_GID), "E_EDGE_LINK_UNSAFE"]] : []),
    ["another group", async () => {}, "E_EDGE_LINK_UNSAFE", { settings: { gid: EDGE_GID + 1, tenant: TENANT } }],
    ["core's own group", async () => {}, "E_EDGE_LINK_GID", { ids: { ...IDS, gid: EDGE_GID } }],
    ["root's group", async () => {}, "E_EDGE_LINK_GID", { settings: { gid: 0, tenant: TENANT }, ids: { ...IDS, gid: 12345 } }],
    ["no directory", async f => rm(f.paths.dir, { recursive: true }), "E_EDGE_LINK_UNSAFE"],
    ["the core link's directory", async () => {}, "E_EDGE_LINK_SHARED", f => ({ linkSocket: join(f.paths.dir, "other.sock") })],
    ["off", async () => {}, "E_EDGE_LINK_OFF", { settings: null }],
    ["no key", async f => rm(f.paths.key), "E_EDGE_LINK_KEY_MISSING"],
    ["a key others can read", async f => chmod(f.paths.key, 0o640), "E_EDGE_LINK_KEY_UNSAFE"],
    ["a key of another owner", async () => {}, "E_EDGE_LINK_KEY_UNSAFE", { ids: { ...IDS, uid: IDS.uid + 1 } }],
    ["a key for another room", replaceKey({ ...BINDING, roomId: "room-test-b" }), "E_EDGE_LINK_BINDING"],
    // Tenant, events off and on: core's own tenant setting decides, the key must carry exactly that tenant.
    ["no core tenant", async () => {}, "E_EDGE_LINK_TENANT", { settings: { gid: EDGE_GID } }],
    ["a malformed core tenant", async () => {}, "E_EDGE_LINK_TENANT", { settings: { gid: EDGE_GID, tenant: "company-a" } }],
    ["events off: a valid key for another tenant", replaceKey({ ...BINDING, tenant: "tenant-company-b" }), "E_EDGE_LINK_BINDING"],
    ["events off: core configured for another tenant", async () => {}, "E_EDGE_LINK_BINDING",
      { settings: { gid: EDGE_GID, tenant: "tenant-company-b" } }],
    ["events on: a valid key for another tenant", replaceKey({ ...BINDING, tenant: "tenant-company-b" }), "E_EDGE_LINK_BINDING",
      { eventsTenant: TENANT }],
    ["events on: core's tenant is not the events tenant", async () => {}, "E_EDGE_LINK_TENANT", { eventsTenant: "tenant-company-b" }],
    ["events on: a key for another office", replaceKey({ ...BINDING, officeId: "office-test-b" }),
      "E_EDGE_LINK_BINDING", { eventsTenant: TENANT }],
    ["the core link key's secret", async f => {
      const secretBytes = randomBytes(32);
      await writeFile(f.linkKeyPath, JSON.stringify({ keyId: "svc-seat-test-0a0b0c0d", secret: secretBytes.toString("base64url") }), { mode: 0o600 });
      const text = JSON.parse(newEdgeLinkKeyText(BINDING));
      await rm(f.paths.key);
      await writeFile(f.paths.key, JSON.stringify({ ...text, secret: secretBytes.toString("base64url") }), { mode: 0o600 });
    }, "E_EDGE_LINK_KEY_SHARED"],
    ["something else at the socket path", async f => writeFile(f.paths.socket, ""), "E_SOCKET_PATH_TAKEN"],
  ];
  try {
    for (const [why, prepare, code, overrides = {}] of cases) {
      const f = await files();
      try {
        await prepare(f);
        const extra = typeof overrides === "function" ? overrides(f) : overrides;
        // A start that should have been refused is closed at once, so a missed refusal fails instead of hanging.
        const outcome = await start(f, extra).then(async core => { await core.close(); return "started"; }, error => error.code);
        assert.equal(outcome, code, why);
      } finally { await f.cleanup(); }
    }
  } finally { await room.cleanup(); }
});

test("compose: default off; the override gives only core the edge socket volume (memory, edge group, 2710) and its key", async () => {
  const { readFile } = await import("node:fs/promises");
  const here = relative => new URL(relative, import.meta.url);
  const base = JSON.parse(await readFile(here("./compose.json"), "utf8"));
  assert.doesNotMatch(JSON.stringify(base), /EDGE_LINK|edge-link/, "the base runtime has no edge link");
  const override = JSON.parse(await readFile(here("./compose.edge-link.json"), "utf8"));
  assert.deepEqual(Object.keys(override.services), ["core"]);
  const core = override.services.core;
  assert.equal(core.environment.AI_OFFICE_EDGE_LINK_ENABLED, "true");
  assert.match(core.environment.AI_OFFICE_EDGE_LINK_GID, /^\$\{AI_OFFICE_EDGE_LINK_GID:\?/);
  assert.match(core.environment.AI_OFFICE_EDGE_LINK_TENANT, /^\$\{AI_OFFICE_EDGE_LINK_TENANT:\?[^}]*\}$/);
  assert.deepEqual(core.volumes, ["edge-link:/edge-link",
    "${AI_OFFICE_EDGE_LINK_KEY_DIR:?set core's owner-only edge link key directory}:/secrets/edge-link:ro"]);
  const volume = override.volumes["edge-link"];
  assert.match(volume.name, /^\$\{AI_OFFICE_EDGE_LINK_VOLUME:\?[^}]+\}$/, "no fixed global name");
  assert.equal(core.environment.AI_OFFICE_EDGE_LINK_VOLUME, volume.name);
  const edgeCompose = JSON.parse(await readFile(here("../connector-edge/compose.connector-edge.json"), "utf8"));
  assert.equal(edgeCompose.volumes["core-edge-link"].name, volume.name, "the edge names the same deployment volume");
  assert.deepEqual([volume.driver, volume.driver_opts.type, volume.driver_opts.device], ["local", "tmpfs", "tmpfs"]);
  assert.match(volume.driver_opts.o, /^size=1m,uid=999,gid=\$\{AI_OFFICE_EDGE_LINK_GID:\?[^}]*\},mode=2710$/);
  assert.doesNotMatch(JSON.stringify(override), /"ports"|"expose"|"networks"|"network_mode"|"host"/);
  assert.deepEqual(edgeLinkPaths("/"), { dir: "/edge-link", socket: "/edge-link/core.sock", key: "/secrets/edge-link/key.json" });
});
