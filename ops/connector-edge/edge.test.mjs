// The connector edge process, offline. It listens on a Unix socket in a
// private temporary directory; requests go over that socket. No TCP port, no
// tunnel, no core, no provider: the seat gate is an in-memory fake.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmod, link, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { sealPairing } from "../../cloudflare-room/src/office-connector-edge.mjs";
import { newEdgeLinkKeyText } from "../../cloudflare-room/src/office-edge-link-key.mjs";
import { GATEWAY_PROTOCOL_VERSIONS } from "../../cloudflare-room/src/office-mcp-gateway.mjs";
import { controlKillSwitch, loadEdgeConfig, main, probeSocket, readServiceIdentity, startConnectorEdge, protocolRejectionLine } from "./edge.mjs";

const HOST = "office-test.example.invalid";
const BEARERS = Object.freeze({ claude: "aot_" + "c".repeat(43), grok: "aot_" + "g".repeat(43) });
const ALL = ["office.task:read", "office.task:write", "office.inbox:read", "office.inbox:ack"];
const here = relative => fileURLToPath(new URL(relative, import.meta.url));

function fakeGate() {
  const creds = new Map(Object.entries(BEARERS).map(([seat, bearer]) => [bearer, seat]));
  const check = bearer => {
    if (!creds.has(bearer)) throw Object.assign(new Error("denied"), { code: "E_UNAUTHENTICATED", status: 401 });
    return { seat: creds.get(bearer), scopes: [...ALL], expiresAt: Date.now() + 3600000 };
  };
  const gate = { inspect: async bearer => check(bearer) };
  for (const op of ["write", "readTask", "readEvent", "readInbox", "ackInbox"]) gate[op] = async bearer => { check(bearer); return {}; };
  return gate;
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "cedgeA1"));
  await chmod(root, 0o700);
  const sockets = join(root, "s"), control = join(root, "control"), pairing = join(root, "pairing");
  for (const dir of [sockets, control, pairing]) await mkdir(dir, { mode: 0o700 });
  const env = { CONNECTOR_EDGE_ENABLED: "true", CONNECTOR_EDGE_PUBLIC_HOST: HOST, CONNECTOR_EDGE_SOCKET: join(sockets, "edge.sock"),
    CONNECTOR_EDGE_CONTROL: control, CONNECTOR_EDGE_CORE_SOCKET: "/run/ai-office-edge-link/core.sock", CONNECTOR_EDGE_CORE_UID: "999",
    CONNECTOR_EDGE_CORE_GID: "64532", CONNECTOR_EDGE_CORE_VOLUME: "ai-office-edge-link-test-0a1b2c3d", CONNECTOR_EDGE_SERVICE_KEY: join(root, "service.json") };
  return { root, sockets, control, pairing, env, cleanup: () => rm(root, { recursive: true, force: true }) };
}

function call(socketPath, { method = "POST", path = "/mcp", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method, path, headers: { host: HOST, "x-forwarded-proto": "https",
      ...(body ? { "content-length": Buffer.byteLength(body) } : {}), ...headers } }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(body);
  });
}
const initialize = bearer => ({ headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json",
  accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: GATEWAY_PROTOCOL_VERSIONS.at(-1), capabilities: {}, clientInfo: { name: "fixture", version: "1" } } }) });

test("configuration: off unless exactly true, no TCP option, every path absolute", async () => {
  const { env, cleanup } = await fixture();
  try {
    assert.deepEqual(loadEdgeConfig({}), { enabled: false });
    for (const value of ["1", "TRUE", "yes", ""]) assert.equal(loadEdgeConfig({ ...env, CONNECTOR_EDGE_ENABLED: value }).enabled, false);
    const config = loadEdgeConfig(env);
    assert.equal(config.enabled, true);
    assert.equal(config.oauth, null);
    for (const url of ["http://runtime:8788", "http://core.edge-link", ""]) {
      assert.throws(() => loadEdgeConfig({ ...env, CONNECTOR_EDGE_CORE_URL: url }), { reason: "core_tcp" });
      assert.throws(() => loadEdgeConfig({ CONNECTOR_EDGE_CORE_URL: url }), { reason: "core_tcp" }, "even while disabled");
    }
    assert.deepEqual([config.coreSocket, config.coreUid, config.coreGid], ["/run/ai-office-edge-link/core.sock", 999, 64532]);
    for (const dir of [env.CONNECTOR_EDGE_CONTROL, dirname(env.CONNECTOR_EDGE_SOCKET), dirname(env.CONNECTOR_EDGE_SERVICE_KEY)]) {
      assert.throws(() => loadEdgeConfig({ ...env, CONNECTOR_EDGE_CORE_SOCKET: join(dir, "core.sock") }), { reason: "core_socket_shared" });
    }
    for (const extra of [{ CONNECTOR_EDGE_PORT: "8790" }, { CONNECTOR_EDGE_LISTEN: "0.0.0.0:8790" }, { CONNECTOR_EDGE_TCP: "1" }]) {
      assert.throws(() => loadEdgeConfig({ ...env, ...extra }), /E_EDGE_CONFIG/, JSON.stringify(extra));
      assert.throws(() => loadEdgeConfig({ ...extra }), /E_EDGE_CONFIG/, "even while disabled");
    }
    for (const bad of [{ CONNECTOR_EDGE_PUBLIC_HOST: "Office.example.invalid" }, { CONNECTOR_EDGE_PUBLIC_HOST: HOST + ":443" },
      { CONNECTOR_EDGE_SOCKET: "edge.sock" }, { CONNECTOR_EDGE_SOCKET: "/a/../edge.sock" }, { CONNECTOR_EDGE_SOCKET: "/" + "a".repeat(120) },
      { CONNECTOR_EDGE_CONTROL: "control" }, { CONNECTOR_EDGE_SERVICE_KEY: undefined },
      { CONNECTOR_EDGE_CORE_SOCKET: undefined }, { CONNECTOR_EDGE_CORE_SOCKET: "core.sock" }, { CONNECTOR_EDGE_CORE_SOCKET: "/" + "c".repeat(120) },
      { CONNECTOR_EDGE_CORE_UID: undefined }, { CONNECTOR_EDGE_CORE_UID: "-1" }, { CONNECTOR_EDGE_CORE_GID: "0" }, { CONNECTOR_EDGE_CORE_GID: "x" },
      { CONNECTOR_EDGE_CORE_VOLUME: undefined }, { CONNECTOR_EDGE_CORE_VOLUME: "ai-office-edge-link" }, { CONNECTOR_EDGE_CORE_VOLUME: "ai-office-edge-link-a" },
      { CONNECTOR_EDGE_CORE_VOLUME: "other-volume-0a1b2c3d" },
      { CONNECTOR_EDGE_DUET_OAUTH: "1" }, { CONNECTOR_EDGE_DUET_OAUTH: "true" }, { CONNECTOR_EDGE_CLIENT_ID: "aioffice-duet-test" },
      { CONNECTOR_EDGE_DUET_OAUTH: "true", CONNECTOR_EDGE_CLIENT_ID: "x", CONNECTOR_EDGE_PAIRING: "/p/pairing.json" }]) {
      assert.throws(() => loadEdgeConfig({ ...env, ...bad }), /E_EDGE_CONFIG/, JSON.stringify(bad));
    }
    const oauth = loadEdgeConfig({ ...env, CONNECTOR_EDGE_DUET_OAUTH: "true", CONNECTOR_EDGE_CLIENT_ID: "aioffice-duet-test",
      CONNECTOR_EDGE_PAIRING: "/run/connector-edge-pairing/pairing.json" });
    assert.deepEqual(oauth.oauth, { clientId: "aioffice-duet-test", pairingPath: "/run/connector-edge-pairing/pairing.json", codePath: null });
    const printed = [];
    assert.equal(await main({}, { out: text => printed.push(text) }), null);
    assert.deepEqual(printed, ["connector_edge_disabled\n"], "disabled means no listener at all");
  } finally {
    await cleanup();
  }
});

test("listens only on an owner-only Unix socket and serves the gateway through it", async () => {
  const { env, control, cleanup } = await fixture();
  let running;
  try {
    running = await startConnectorEdge(loadEdgeConfig(env), { gate: fakeGate() });
    assert.equal(typeof running.server.address(), "string", "a socket path, not a TCP address");
    assert.equal(running.server.address(), env.CONNECTOR_EDGE_SOCKET);
    const info = await stat(env.CONNECTOR_EDGE_SOCKET);
    assert.ok(info.isSocket());
    assert.equal(info.mode & 0o777, 0o600);
    assert.equal((await call(env.CONNECTOR_EDGE_SOCKET, initialize(BEARERS.grok))).status, 503, "stopped until the operator writes run");
    await writeFile(join(control, "run"), "");
    const opened = await call(env.CONNECTOR_EDGE_SOCKET, initialize(BEARERS.grok));
    assert.equal(opened.status, 200, opened.body);
    assert.match(opened.headers["mcp-session-id"], /^[A-Za-z0-9_-]{22}$/);
    assert.equal((await call(env.CONNECTOR_EDGE_SOCKET, { ...initialize(BEARERS.grok), headers: { ...initialize(BEARERS.grok).headers,
      "x-forwarded-proto": "http" } })).status, 400);
    assert.equal((await call(env.CONNECTOR_EDGE_SOCKET, { method: "GET", path: "/.well-known/oauth-authorization-server" })).status, 404,
      "no OAuth paths unless the Duet front is on");
    await writeFile(join(control, "kill"), "");
    assert.equal((await call(env.CONNECTOR_EDGE_SOCKET, initialize(BEARERS.grok))).status, 503, "kill wins over run");
  } finally {
    await running?.close();
    await cleanup();
  }
});

test("the Duet front through the socket: metadata and a seat-checked pairing", async () => {
  const { env, control, pairing, cleanup } = await fixture();
  let running;
  try {
    const config = loadEdgeConfig({ ...env, CONNECTOR_EDGE_DUET_OAUTH: "true", CONNECTOR_EDGE_CLIENT_ID: "aioffice-duet-test",
      CONNECTOR_EDGE_PAIRING: join(pairing, "pairing.json") });
    const { code, record } = sealPairing({ bearer: BEARERS.claude, bearerExpiresAt: Date.now() + 3600000,
      clientId: "aioffice-duet-test", ttlMs: 600000, now: Date.now });
    await writeFile(join(pairing, "pairing.json"), JSON.stringify(record), { mode: 0o600 });
    await writeFile(join(control, "run"), "");
    running = await startConnectorEdge(config, { gate: fakeGate() });
    const metadata = await call(env.CONNECTOR_EDGE_SOCKET, { method: "GET", path: "/.well-known/oauth-authorization-server" });
    assert.equal(metadata.status, 200);
    assert.equal(JSON.parse(metadata.body).issuer, `https://${HOST}`);
    const challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
    const query = new URLSearchParams({ response_type: "code", client_id: "aioffice-duet-test",
      redirect_uri: "https://claude.ai/api/mcp/auth_callback", code_challenge: challenge, code_challenge_method: "S256", state: "s1" });
    const page = await call(env.CONNECTOR_EDGE_SOCKET, { method: "GET", path: "/authorize?" + query });
    assert.equal(page.status, 200, page.body);
    const id = /name="request" value="([A-Za-z0-9_-]{22})"/.exec(page.body)[1];
    const body = new URLSearchParams({ request: id, pairing_code: code }).toString();
    const consent = await call(env.CONNECTOR_EDGE_SOCKET, { method: "POST", path: "/authorize", body,
      headers: { origin: `https://${HOST}`, "content-type": "application/x-www-form-urlencoded" } });
    assert.equal(consent.status, 302, consent.body);
    assert.match(consent.headers.location, /^https:\/\/claude\.ai\/api\/mcp\/auth_callback\?code=/);
  } finally {
    await running?.close();
    await cleanup();
  }
});

test("start refuses a shared socket directory, a path held by something else, and a disabled config", async () => {
  const { env, sockets, cleanup } = await fixture();
  try {
    await assert.rejects(startConnectorEdge({ enabled: false }), /E_EDGE_CONFIG/);
    await chmod(sockets, 0o750);
    await assert.rejects(startConnectorEdge(loadEdgeConfig(env), { gate: fakeGate() }), { reason: "socket_dir" });
    await chmod(sockets, 0o700);
    await writeFile(env.CONNECTOR_EDGE_SOCKET, "not a socket");
    await assert.rejects(startConnectorEdge(loadEdgeConfig(env), { gate: fakeGate() }), { reason: "socket_path_taken" });
    await rm(env.CONNECTOR_EDGE_SOCKET);
    // A live socket belongs to another edge: refused, left alone.
    const live = createServer();
    await new Promise(done => live.listen(env.CONNECTOR_EDGE_SOCKET, done));
    try {
      const second = await startConnectorEdge(loadEdgeConfig(env), { gate: fakeGate() })
        .then(async running => { await running.close(); return "started"; }, error => error.reason);
      assert.equal(second, "socket_in_use");
    } finally {
      await new Promise(done => live.close(() => done()));
    }
    // A dead socket left by a killed process is replaced.
    const child = spawn(process.execPath, ["-e", `require("net").createServer().listen(${JSON.stringify(env.CONNECTOR_EDGE_SOCKET)}, () => process.stdout.write("up"))`]);
    await new Promise(done => child.stdout.once("data", done));
    child.kill("SIGKILL");
    await new Promise(done => child.once("exit", done));
    assert.ok((await stat(env.CONNECTOR_EDGE_SOCKET)).isSocket(), "the dead socket is still there");
    const running = await startConnectorEdge(loadEdgeConfig(env), { gate: fakeGate() });
    await running.close();
  } finally {
    await cleanup();
  }
});

test("the edge's own socket: a failed probe fails closed and leaves the socket alone; a vanished one is fine", async () => {
  const { env, cleanup } = await fixture();
  try {
    // A dead socket inode: listen, keep a second name, close (which removes the first), move it back.
    const old = createServer();
    await new Promise(done => old.listen(env.CONNECTOR_EDGE_SOCKET, done));
    await link(env.CONNECTOR_EDGE_SOCKET, env.CONNECTOR_EDGE_SOCKET + ".kept");
    await new Promise(done => old.close(() => done()));
    await rename(env.CONNECTOR_EDGE_SOCKET + ".kept", env.CONNECTOR_EDGE_SOCKET);
    const before = (await stat(env.CONNECTOR_EDGE_SOCKET)).ino;
    for (const probe of [async () => { throw Object.assign(new Error("x"), { reason: "socket_probe" }); }, async () => "unknown",
      async () => undefined]) {
      const outcome = await startConnectorEdge(loadEdgeConfig(env), { gate: fakeGate(), probe })
        .then(async running => { await running.close(); return "started"; }, error => error.reason);
      assert.equal(outcome, "socket_probe");
      assert.equal((await stat(env.CONNECTOR_EDGE_SOCKET)).ino, before, "not unlinked");
    }
    const running = await startConnectorEdge(loadEdgeConfig(env), { gate: fakeGate(),
      probe: async path => { await rm(path); return "gone"; } });
    await running.close();
    // The probe itself: only ECONNREFUSED is dead and ENOENT gone; any other error or no answer is socket_probe.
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
      await assert.rejects(probeSocket("/x", { dial: fake("error", code) }), { reason: "socket_probe" }, String(code));
    }
    await assert.rejects(probeSocket("/x", { dial: fake(null), timeoutMs: 20 }), { reason: "socket_probe" }, "no answer");
  } finally {
    await cleanup();
  }
});

test("control switch and service key file rules", async () => {
  const { root, control, cleanup } = await fixture();
  try {
    const engaged = controlKillSwitch(control);
    assert.equal(engaged(), true, "no run file: stopped");
    await writeFile(join(control, "run"), "");
    assert.equal(engaged(), false);
    await writeFile(join(control, "kill"), "");
    assert.equal(engaged(), true);
    assert.equal(controlKillSwitch(join(root, "missing"))(), true, "unreadable: stopped");
    assert.throws(() => controlKillSwitch("control"), TypeError);
    const key = join(root, "service.json");
    const room = { tenant: "tenant-company-a", officeId: "office-test-company-a", roomId: "room-test-company-a" };
    const content = newEdgeLinkKeyText(room, { random: size => Buffer.alloc(size, 7) });
    await writeFile(key, content, { mode: 0o600 });
    const identity = await readServiceIdentity(key);
    assert.equal(identity.keyId, "svc-edge-link-070707070707");
    assert.ok(!JSON.stringify(identity).includes(Buffer.alloc(32, 7).toString("base64url")));
    assert.equal((await readServiceIdentity(key, room)).keyId, identity.keyId);
    await assert.rejects(readServiceIdentity(key, { ...room, tenant: "tenant-company-b" }), { reason: "service_key_room" });
    await chmod(key, 0o640);
    await assert.rejects(readServiceIdentity(key), { reason: "service_key" });
    await chmod(key, 0o600);
    await writeFile(key, JSON.stringify({ keyId: "svc-connector-edge", secret: Buffer.alloc(32, 7).toString("base64url") }));
    await assert.rejects(readServiceIdentity(key), { reason: "service_key" }, "the core link key format is refused");
  } finally {
    await cleanup();
  }
});

test("compose: no published port, the edge on no network at all (core only by its edge socket), the tunnel only on its own egress network", async () => {
  const compose = JSON.parse(await readFile(here("./compose.connector-edge.json"), "utf8"));
  const text = JSON.stringify(compose);
  assert.doesNotMatch(text, /"ports"|"expose"|"host"|TUNNEL_TOKEN|"privileged"|CORE_URL|8788/);
  const edge = compose.services["connector-edge"], tunnel = compose.services.cloudflared;
  assert.equal(edge.network_mode, "none");
  assert.equal(edge.networks, undefined);
  assert.equal(tunnel.network_mode, undefined);
  assert.deepEqual(tunnel.networks, ["tunnel-egress"]);
  assert.deepEqual(Object.keys(compose.networks), ["tunnel-egress"]);
  assert.deepEqual(edge.group_add, ["${AI_OFFICE_EDGE_LINK_GID:?set the edge link group ID}"]);
  assert.equal(edge.environment.CONNECTOR_EDGE_CORE_GID, edge.group_add[0]);
  assert.deepEqual(edge.volumes.find(v => v.source === "core-edge-link"),
    { type: "volume", source: "core-edge-link", target: "/run/ai-office-edge-link", read_only: true });
  // No fixed global name: the deployment's own explicit volume, the same variable core's override uses.
  const volumeName = compose.volumes["core-edge-link"].name;
  assert.match(volumeName, /^\$\{AI_OFFICE_EDGE_LINK_VOLUME:\?[^}]+\}$/);
  assert.deepEqual(compose.volumes["core-edge-link"], { external: true, name: volumeName });
  assert.equal(edge.environment.CONNECTOR_EDGE_CORE_VOLUME, volumeName);
  assert.doesNotMatch(text, /"ai-office-edge-link"/);
  assert.ok(!tunnel.volumes.some(v => v.source === "core-edge-link"), "the tunnel never sees core's socket");
  assert.deepEqual(tunnel.profiles, ["tunnel-disabled"]);
  assert.deepEqual(edge.profiles, ["connector-edge"]);
  assert.equal(edge.environment.CONNECTOR_EDGE_ENABLED, "false");
  assert.equal(edge.environment.CONNECTOR_EDGE_DUET_OAUTH, undefined);
  for (const service of [edge, tunnel]) {
    assert.equal(service.user, "65532:65532", "the same unprivileged user, so only these two can open the 0600 socket");
    assert.equal(service.read_only, true);
    assert.deepEqual(service.cap_drop, ["ALL"]);
    assert.equal(service.restart, "no");
    assert.ok(service.volumes.some(v => v.source === "connector-edge-socket" && v.target === "/run/connector-edge"));
  }
  // The socket volume is the tunnel's only way in; nothing else mounts it.
  const mounts = Object.entries(compose.services).filter(([, s]) => s.volumes?.some(v => v.source === "connector-edge-socket"));
  assert.deepEqual(mounts.map(([name]) => name).sort(), ["cloudflared", "connector-edge"]);
  assert.ok(edge.volumes.filter(v => v.type === "bind").every(v => v.read_only === true));
  assert.ok(tunnel.volumes.filter(v => v.type === "bind").every(v => v.read_only === true));
  assert.ok(!Object.keys(tunnel).includes("environment"), "no token in the environment");
  const readme = await readFile(here("./README.md"), "utf8");
  const ingress = /```yaml\n([\s\S]*?)```/.exec(readme)[1];
  assert.match(ingress, /service: unix:\/run\/connector-edge\/edge\.sock/);
  assert.match(ingress, /path: \^\/mcp\$/);
  assert.match(ingress, /service: http_status:404\s*$/);
  assert.doesNotMatch(ingress, /noTLSVerify|http:\/\/|:8790/);
});

test("CLI local protocol diagnostics accept only fixed gateway -32602 classifications", () => {
  const mark="FICTIONAL-NOT-LOGGED";
  assert.equal(protocolRejectionLine({layer:"gateway",status:200,reason:"initialize_clientinfo_shape",request:42,body:mark,authorization:mark}),"connector_edge_protocol_rejection_initialize_clientinfo_shape\n");
  for(const entry of [
    {layer:"gateway",status:200,reason:mark}, {layer:"edge",status:200,reason:"tool_unavailable"},
    {layer:"gateway",status:400,reason:"tool_unavailable"}, {layer:"gateway",status:200,reason:"tool_unavailable\n"+mark},
    {layer:mark,status:200,reason:"tool_unavailable"}, null
  ]) assert.equal(protocolRejectionLine(entry),null);
});

test("HTTP refusals match complete tuples and never copy extra fields", async () => {
  const { httpRefusalLine } = await import("./edge.mjs");
  const { createRelayHandler } = await import("./https-relay.mjs");
  const entry = { layer: "gateway", status: 429, reason: "session_limit", request: 42, detail: "PRIVATE" };
  assert.deepEqual(JSON.parse(httpRefusalLine(entry)), { layer: "gateway", status: 429, reason: "session_limit" });
  for (const change of [{ layer: "edge" }, { status: 400 }, { reason: "session_limit\nPRIVATE" },
    { reason: "constructor" }, { layer: "edge", reason: "mcp" }, { status: "429" }]) {
    assert.equal(httpRefusalLine({ ...entry, ...change }), null);
  }
  const lines = [];
  const relay = createRelayHandler({ publicHost: "fixture.invalid", killSwitch: () => false,
    forward: async () => ({ status: 429, body: Buffer.from("PRIVATE") }),
    log: entry => lines.push(JSON.parse(httpRefusalLine({ layer: "relay", ...entry }))) });
  const req = { method: "POST", path: "/mcp", rawHeaders: ["Host", "fixture.invalid", "Content-Length", "7"],
    body: Buffer.from("PRIVATE") };
  assert.equal((await relay.handle({ ...req, rawHeaders: [...req.rawHeaders, "Host", "PRIVATE"] })).status, 400);
  assert.equal((await relay.handle(req)).status, 429);
  assert.deepEqual(lines, [{ layer: "relay", status: 400, reason: "duplicate" },
    { layer: "relay", status: 429, reason: "upstream" }]);
});
