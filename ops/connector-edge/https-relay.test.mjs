// A-ext prototype tests, offline: a throwaway local CA and server certificate made here with openssl (fictional names,
// deleted afterwards), the relay on loopback and on a Unix socket, and a stand-in edge on a Unix socket that records what
// reaches it. No network beyond loopback, no provider, no real credential.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CLAUDE_HOSTED_REDIRECT_URI, createConnectorEdge, createMemoryPairingStore, sealPairing } from "../../cloudflare-room/src/office-connector-edge.mjs";
import { createHash } from "node:crypto";
import { handleIngress } from "../connector-ingress-worker/worker.mjs";
import { createGatewayNodeListener, createOfficeMcpGateway, GATEWAY_PROTOCOL_VERSIONS } from "../../cloudflare-room/src/office-mcp-gateway.mjs";
import { EDGE_GATEWAY_LIMITS, EDGE_LISTENER_LIMITS, EDGE_OAUTH_LIMITS } from "./edge.mjs";
import { connect as netConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { link, symlink } from "node:fs/promises";
import { checkEdgePaths, createRelayHandler, createRelayServer, loadRelayConfig, parseListen, readTlsFiles, RELAY_LIMITS, startRelay }
  from "./https-relay.mjs";

const HOST = "office-test.example.invalid";
/** A fresh temp directory by its canonical path (macOS: /var is a link to /private/var, which the relay refuses). */
const tempDir = async prefix => realpath(await mkdtemp(join(tmpdir(), prefix)));
const BEARER = "aot_" + "a".repeat(43);

async function pki(dir) {
  const run = args => execFileSync("openssl", args, { cwd: dir, stdio: "ignore" });
  run(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "1",
    "-subj", "/CN=Fictional Test Relay CA"]);
  run(["req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "relay.key", "-out", "relay.csr",
    "-subj", "/CN=" + HOST]);
  await writeFile(join(dir, "ext.cnf"), `subjectAltName=DNS:${HOST}\n`);
  run(["x509", "-req", "-in", "relay.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "relay.pem", "-days", "1",
    "-extfile", "ext.cnf"]);
  await chmod(join(dir, "relay.key"), 0o600);
  await chmod(join(dir, "relay.pem"), 0o644);
  // The tunnel's side: a separate private client CA and one client certificate, plus a stranger's CA and certificate.
  for (const name of ["tunnel", "stranger"]) {
    run(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", `${name}-ca.key`, "-out", `${name}-ca.pem`,
      "-days", "1", "-subj", `/CN=Fictional ${name} CA`]);
    run(["req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.csr`,
      "-subj", `/CN=fictional-${name}`]);
    run(["x509", "-req", "-in", `${name}.csr`, "-CA", `${name}-ca.pem`, "-CAkey", `${name}-ca.key`, "-CAcreateserial", "-out", `${name}.pem`,
      "-days", "1"]);
  }
  await chmod(join(dir, "tunnel-ca.pem"), 0o644);
  const file = name => readFile(join(dir, name));
  return { ca: await file("ca.pem"), certPath: join(dir, "relay.pem"), keyPath: join(dir, "relay.key"), clientCaPath: join(dir, "tunnel-ca.pem"),
    tunnel: { cert: await file("tunnel.pem"), key: await file("tunnel.key") }, stranger: { cert: await file("stranger.pem"), key: await file("stranger.key") } };
}

/** A stand-in for the connector edge: records each request and answers as told. */
async function fakeEdge(dir) {
  const seen = [];
  const behaviour = { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "s-1", "set-cookie": "x=1",
    "x-powered-by": "edge", "access-control-allow-origin": "*" }, body: '{"ok":true}', delay: 0 };
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      seen.push({ method: req.method, path: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
      if (behaviour.reset) return req.socket.destroy(); // received, then the connection breaks with no answer
      setTimeout(() => { res.writeHead(behaviour.status, behaviour.headers); res.end(behaviour.body); }, behaviour.delay);
    });
  });
  const socketPath = join(dir, "edge.sock");
  await new Promise(ok => server.listen(socketPath, ok));
  await chmod(socketPath, 0o600);
  return { seen, behaviour, socketPath, close: () => new Promise(ok => { server.close(() => ok()); server.closeAllConnections?.(); }) };
}

/** The real connector edge and MCP gateway on a Unix socket, over a stand-in seat gate (one fictional Claude bearer). */
async function realEdge(dir, oauth = false) {
  const denied = () => Object.assign(new Error("denied"), { code: "E_UNAUTHENTICATED", status: 401 });
  const scopes = ["office.task:read", "office.task:write", "office.inbox:read", "office.inbox:ack"];
  const gate = { inspect: async bearer => { if (bearer !== BEARER) throw denied(); return { seat: "claude", scopes: [...scopes], expiresAt: Date.now() + 3600000 }; } };
  for (const op of ["write", "readTask", "readEvent", "readInbox", "ackInbox"]) gate[op] = async () => ({ op });
  const sleep = (ms, signal) => new Promise(ok => { const t = setTimeout(ok, ms); signal?.addEventListener("abort", () => { clearTimeout(t); ok(); }); });
  const gateway = createOfficeMcpGateway({ enabled: true, killSwitch: () => false, gate, allowedHost: HOST, bearerPattern: /^aot_[A-Za-z0-9_-]{43}$/,
    limits: EDGE_GATEWAY_LIMITS, now: Date.now, sleep });
  const clientId="aioffice-csrf-fixture";
  const pairing=oauth?sealPairing({bearer:BEARER,bearerExpiresAt:Date.now()+3500000,clientId,ttlMs:600000,now:Date.now}):null;
  const edge = createConnectorEdge({ enabled: true, killSwitch: () => false, publicHost: HOST, gateway, now: Date.now, sleep,
    ...(oauth?{oauth:{enabled:true,clientId,pairings:createMemoryPairingStore(pairing.record),inspect:gate.inspect,limits:EDGE_OAUTH_LIMITS}}:{}) });
  const server = createServer(createGatewayNodeListener(edge, EDGE_LISTENER_LIMITS));
  const socketPath = join(dir, "edge.sock");
  await new Promise(ok => server.listen(socketPath, ok));
  await chmod(socketPath, 0o600);
  return { seen: [], behaviour: {}, socketPath, pairingCode:pairing?.code,clientId, close: () => new Promise(ok => { server.close(() => ok()); server.closeAllConnections?.(); }) };
}

async function world(options = {}) {
  const dir = await tempDir("relay-");
  const opened = [];
  try {
    return await build(dir, opened, options);
  } catch (error) {
    // Close whatever setup opened, then remove the directory, even when setup fails part way.
    for (const close of opened.reverse()) await close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

async function build(dir, opened, { oauth = false, unix = false, real = false }) {
  const tls = await pki(dir);
  const edgeDir = join(dir, "edge"), control = join(dir, "control"), listenDir = join(dir, "relay");
  for (const d of [edgeDir, control, listenDir]) await mkdir(d, { mode: 0o700 });
  await chmod(listenDir, 0o700);
  await writeFile(join(control, "run"), "");
  const edge = real ? await realEdge(edgeDir,oauth) : await fakeEdge(edgeDir);
  opened.push(() => edge.close());
  const env = { CONNECTOR_RELAY_ENABLED: "true", CONNECTOR_RELAY_LISTEN: unix ? join(listenDir, "relay.sock") : "127.0.0.1:0",
    CONNECTOR_RELAY_TLS_CERT: tls.certPath, CONNECTOR_RELAY_TLS_KEY: tls.keyPath, CONNECTOR_RELAY_EDGE_SOCKET: edge.socketPath,
    CONNECTOR_RELAY_PUBLIC_HOST: HOST, CONNECTOR_RELAY_CONTROL: control, ...(oauth ? { CONNECTOR_RELAY_OAUTH: "true" } : {}),
    CONNECTOR_RELAY_CLIENT_CA: tls.clientCaPath };
  // Port 0 is refused by the config (1024-65535); the tests bind an ephemeral loopback port through the same code path.
  const config = unix ? loadRelayConfig(env) : { ...loadRelayConfig({ ...env, CONNECTOR_RELAY_LISTEN: "127.0.0.1:1024" }),
    listen: { host: "127.0.0.1", port: 0 } };
  const log = [];
  const relay = await startRelay(config, { log: entry => log.push(entry) });
  opened.push(() => relay.close());
  const target = unix ? { socketPath: config.listen.path } : { host: "127.0.0.1", port: relay.server.address().port };
  /** One HTTPS request to the relay, verifying the relay's certificate against the throwaway CA. */
  const send = ({ method = "POST", path = "/mcp", headers = {}, body = "{}", rawHeaders, tlsOptions = {} } = {}) =>
    new Promise((ok, fail) => {
      const req = httpsRequest({ ...target, method, path, servername: HOST, ca: tls.ca, cert: tls.tunnel.cert, key: tls.tunnel.key, agent: false, setHost: false,
        headers: rawHeaders ?? { host: HOST, "content-type": "application/json", "content-length": String(Buffer.byteLength(body)), ...headers },
        ...tlsOptions }, res => {
        const chunks = [];
        res.on("data", chunk => chunks.push(chunk));
        res.on("end", () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
      });
      req.on("error", fail);
      req.end(body);
    });
  return { dir, tls, env, edge, relay, send, control, log, target,
    close: async () => { await relay.close(); await edge.close(); await rm(dir, { recursive: true, force: true }); } };
}

test("off by default; every setting is exact, the listener is loopback or a socket path only", () => {
  assert.equal(loadRelayConfig({}), null);
  assert.equal(loadRelayConfig({ CONNECTOR_RELAY_ENABLED: "false" }), null);
  assert.throws(() => loadRelayConfig({ CONNECTOR_RELAY_ENABLED: "TRUE" }), { reason: "enabled" });
  const base = { CONNECTOR_RELAY_ENABLED: "true", CONNECTOR_RELAY_LISTEN: "127.0.0.1:8443", CONNECTOR_RELAY_TLS_CERT: "/t/relay.pem",
    CONNECTOR_RELAY_TLS_KEY: "/t/relay.key", CONNECTOR_RELAY_EDGE_SOCKET: "/run/connector-edge/edge.sock", CONNECTOR_RELAY_PUBLIC_HOST: HOST,
    CONNECTOR_RELAY_CONTROL: "/control", CONNECTOR_RELAY_CLIENT_CA: "/t/client-ca.pem" };
  assert.equal(loadRelayConfig(base).oauth, false);
  assert.equal(loadRelayConfig(base).clientCaPath, "/t/client-ca.pem");
  for (const [change, reason] of [
    [{ CONNECTOR_RELAY_LISTEN: "0.0.0.0:8443" }, "listen"], [{ CONNECTOR_RELAY_LISTEN: "10.0.0.5:8443" }, "listen"],
    [{ CONNECTOR_RELAY_LISTEN: "localhost:8443" }, "listen"], [{ CONNECTOR_RELAY_LISTEN: "127.0.0.1:80" }, "listen"],
    [{ CONNECTOR_RELAY_LISTEN: "127.0.0.2:8443" }, "listen"], [{ CONNECTOR_RELAY_LISTEN: "relay.sock" }, "listen"],
    [{ CONNECTOR_RELAY_CLIENT_CA: undefined }, "client_ca"], [{ CONNECTOR_RELAY_CLIENT_CA: "" }, "client_ca"],
    [{ CONNECTOR_RELAY_CLIENT_CA: "client-ca.pem" }, "client_ca"], [{ CONNECTOR_RELAY_TLS_KEY: "key.pem" }, "tls_key"], [{ CONNECTOR_RELAY_EDGE_SOCKET: "/a/../edge.sock" }, "edge_socket"],
    [{ CONNECTOR_RELAY_PUBLIC_HOST: "Office.example.invalid" }, "public_host"], [{ CONNECTOR_RELAY_PUBLIC_HOST: "h.invalid:443" }, "public_host"],
    [{ CONNECTOR_RELAY_OAUTH: "yes" }, "oauth"], [{ CONNECTOR_RELAY_UPSTREAM: "http://elsewhere" }, "unknown_setting"],
    [{ CONNECTOR_RELAY_LISTEN: "/run/connector-edge/relay.sock" }, "listen_shared"],
  ]) assert.throws(() => loadRelayConfig({ ...base, ...change }), { reason }, JSON.stringify(change));
  assert.deepEqual(parseListen("[::1]:9443"), { host: "::1", port: 9443 });
});

test("the key must be this user's, mode 0600; the certificate not writable by others", async () => {
  const dir = await tempDir("relay-tls-");
  try {
    const tls = await pki(dir);
    await readTlsFiles(tls);
    await assert.rejects(readTlsFiles({ ...tls, clientCaPath: undefined }), { reason: "client_ca" });
    await chmod(tls.clientCaPath, 0o666);
    await assert.rejects(readTlsFiles(tls), { reason: "client_ca_unsafe" });
    await chmod(tls.clientCaPath, 0o644);
    const invalid = join(dir, "invalid-ca.pem");
    for (const material of ["", "not a certificate", await readFile(tls.certPath),
      Buffer.concat([await readFile(tls.clientCaPath), Buffer.from("not another certificate")])]) {
      await writeFile(invalid, material, { mode: 0o644 });
      await assert.rejects(readTlsFiles({ ...tls, clientCaPath: invalid }), { reason: "client_ca_invalid" });
    }
    await chmod(tls.keyPath, 0o640);
    await assert.rejects(readTlsFiles(tls), { reason: "tls_key_unsafe" });
    await chmod(tls.keyPath, 0o600);
    await chmod(tls.certPath, 0o666);
    await assert.rejects(readTlsFiles(tls), { reason: "tls_cert_unsafe" });
    await chmod(tls.certPath, 0o644);
    await assert.rejects(readTlsFiles(tls, { uid: 12345 }), { reason: "tls_key_unsafe" }, "another user's key");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("POST /mcp reaches the edge with the bearer and a fixed header set; forwarded, cf-* and cookie headers never pass", async () => {
  const w = await world();
  try {
    const reply = await w.send({ body: '{"jsonrpc":"2.0","id":1,"method":"initialize"}', headers: { authorization: `Bearer ${BEARER}`,
      accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25", "x-forwarded-for": "203.0.113.9",
      "x-forwarded-proto": "http", forwarded: "for=203.0.113.9", "cf-connecting-ip": "203.0.113.9", cookie: "session=x",
      "x-office-service-key": "guess", "user-agent": "fixture" } });
    assert.equal(reply.status, 200);
    assert.equal(reply.body, '{"ok":true}');
    assert.equal(reply.headers["mcp-session-id"], "s-1");
    for (const name of ["set-cookie", "x-powered-by", "access-control-allow-origin"]) assert.equal(reply.headers[name], undefined, name);
    const [got] = w.edge.seen;
    assert.deepEqual([got.method, got.path, got.body], ["POST", "/mcp", '{"jsonrpc":"2.0","id":1,"method":"initialize"}']);
    assert.deepEqual(Object.keys(got.headers).sort(), ["accept", "authorization", "connection", "content-length", "content-type", "host",
      "mcp-protocol-version", "x-forwarded-proto"]);
    assert.equal(got.headers["x-forwarded-proto"], "https", "set by the relay, which ended TLS");
    assert.equal(got.headers.authorization, `Bearer ${BEARER}`, "passed through unchanged");
    assert.ok(w.log.every(entry => Object.keys(entry).sort().join() === "reason,request,status"));
    assert.ok(!JSON.stringify(w.log).includes("aot_"));
  } finally { await w.close(); }
});

test("one fixed endpoint: anything else is refused before the edge sees it", async () => {
  const w = await world();
  try {
    const cases = [
      [{ headers: { host: "other.example.invalid" } }, 421, "another host"],
      [{ path: "/mcp/" }, 404, "trailing slash"], [{ path: "/MCP" }, 404, "case"], [{ path: "/%6Dcp" }, 404, "encoded"],
      [{ path: "/mcp?x=1" }, 404, "query"], [{ path: "/internal/meeting/v1" }, 404, "core path"], [{ path: "/token" }, 404, "OAuth off"],
      [{ path: "/.well-known/oauth-authorization-server", method: "GET", body: "" }, 404, "OAuth off"],
      [{ method: "GET", body: "" }, 405, "GET /mcp"], [{ method: "PUT" }, 405, "PUT"],
      [{ body: "x".repeat(RELAY_LIMITS.maxBodyBytes + 1) }, 413, "too large"],
    ];
    for (const [options, status, why] of cases) assert.equal((await w.send(options)).status, status, why);
    const raw = extra => ({ rawHeaders: ["host", HOST, "content-type", "application/json", ...extra] });
    assert.equal((await w.send({ ...raw(["transfer-encoding", "chunked"]), body: "" })).status, 400, "chunked");
    assert.equal((await w.send({ ...raw(["content-length", "2", "authorization", `Bearer ${BEARER}`, "authorization", "Bearer x"]) })).status,
      400, "duplicate authorization");
    assert.equal((await w.send({ rawHeaders: ["host", HOST, "host", HOST, "content-length", "2"] })).status, 400, "duplicate host");
    assert.equal(w.edge.seen.length, 0, "nothing reached the edge");
  } finally { await w.close(); }
});

test("with the OAuth paths on, exactly the edge's four routes pass; a query only on GET /authorize", async () => {
  const w = await world({ oauth: true });
  try {
    assert.equal((await w.send({ method: "GET", path: "/.well-known/oauth-protected-resource/mcp", body: "" })).status, 200);
    assert.equal((await w.send({ method: "GET", path: "/authorize?client_id=fictional&state=s", body: "" })).status, 200);
    assert.equal((await w.send({ path: "/token", body: "grant_type=authorization_code" })).status, 200);
    assert.equal((await w.send({ method: "GET", path: "/token", body: "" })).status, 405);
    assert.equal((await w.send({ path: "/token?x=1" })).status, 404);
    assert.equal((await w.send({ path: "/register" })).status, 404, "no dynamic client registration");
    assert.deepEqual(w.edge.seen.map(item => item.path), ["/.well-known/oauth-protected-resource/mcp", "/authorize?client_id=fictional&state=s",
      "/token"]);
  } finally { await w.close(); }
});

test("kill switch, edge down, slow edge, oversized answer: fixed refusals; a write's outcome is reported unknown", async () => {
  const w = await world();
  try {
    await writeFile(join(w.control, "kill"), "");
    assert.equal((await w.send()).status, 503);
    await rm(join(w.control, "kill"));
    await rm(join(w.control, "run"));
    assert.equal((await w.send()).status, 503, "no run file, no relay");
    await writeFile(join(w.control, "run"), "");
    assert.equal(w.edge.seen.length, 0);
    w.edge.behaviour.delay = RELAY_LIMITS.callTimeoutMs + 500;
    const slow = await w.send();
    assert.deepEqual([slow.status, JSON.parse(slow.body).error], [504, "Outcome unknown"]);
    w.edge.behaviour.delay = 0;
    w.edge.behaviour.body = "x".repeat(RELAY_LIMITS.maxResponseBytes + 1);
    assert.equal((await w.send()).status, 504, "POST: an oversized answer after sending is an unknown outcome");
    await w.edge.close();
    assert.equal((await w.send()).status, 503, "edge socket gone: nothing was sent");
  } finally { await w.close().catch(() => {}); }
});

test("TLS only: plain HTTP and TLS 1.2 are refused; the Unix socket listener is 0600 and speaks TLS too", async () => {
  const w = await world();
  try {
    const plain = await new Promise(ok => {
      const req = httpRequest({ host: "127.0.0.1", port: w.target.port, method: "POST", path: "/mcp", headers: { host: HOST } }, res => ok(res.statusCode));
      req.on("error", () => ok("refused"));
      req.end("{}");
    });
    assert.notEqual(plain, 200);
    await assert.rejects(w.send({ tlsOptions: { maxVersion: "TLSv1.2" } }));
    assert.equal(w.edge.seen.length, 0);
  } finally { await w.close(); }
  const u = await world({ unix: true });
  try {
    const { lstat } = await import("node:fs/promises");
    assert.equal((await lstat(u.target.socketPath)).mode & 0o777, 0o600);
    assert.equal((await u.send({ headers: { authorization: `Bearer ${BEARER}` } })).status, 200);
  } finally { await u.close(); }
});

test("the handler alone: concurrency cap and an engaged kill switch withhold a finished answer", async () => {
  let release, kill = false;
  const forward = () => new Promise(ok => { release = () => ok({ status: 200, headers: {}, body: Buffer.from("{}") }); });
  const handler = createRelayHandler({ publicHost: HOST, killSwitch: () => kill, forward, limits: { ...RELAY_LIMITS, maxInFlight: 1 } });
  const request = { method: "POST", path: "/mcp", rawHeaders: ["host", HOST, "content-length", "2"], body: Buffer.from("{}") };
  const first = handler.handle(request);
  assert.equal((await handler.handle(request)).status, 503, "busy");
  kill = true;
  release();
  assert.equal((await first).status, 504, "kill switch engaged while a change was at the edge: outcome unknown");
  assert.throws(() => createRelayHandler({ publicHost: HOST, killSwitch: () => false, forward, oauth: "true" }), TypeError);
  kill = false;
  const upgrade = await handler.handle({ ...request, rawHeaders: ["host", HOST, "content-length", "2", "upgrade", "websocket"] });
  assert.equal(upgrade.status, 400, "Upgrade alone, without a Connection nomination");
});

test("in front of the real connector edge and MCP gateway: the seat's bearer opens a session and lists its tools; a wrong bearer is 401", async () => {
  const w = await world({ real: true });
  try {
    const rpc = (message, headers = {}) => w.send({ body: JSON.stringify(message), headers: { authorization: `Bearer ${BEARER}`,
      accept: "application/json, text/event-stream", ...headers } });
    const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: GATEWAY_PROTOCOL_VERSIONS.at(-1),
      capabilities: {}, clientInfo: { name: "fixture", version: "1" } } });
    assert.equal(init.status, 200, init.body);
    const session = { "mcp-session-id": init.headers["mcp-session-id"], "mcp-protocol-version": JSON.parse(init.body).result.protocolVersion };
    assert.ok(session["mcp-session-id"]);
    assert.equal((await rpc({ jsonrpc: "2.0", method: "notifications/initialized" }, session)).status, 202);
    const list = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, session);
    assert.deepEqual(JSON.parse(list.body).result.tools.map(tool => tool.name),
      ["office_task_write", "office_task_read", "office_event_read", "office_inbox_read", "office_inbox_ack"]);
    const wrong = await w.send({ body: "{}", headers: { authorization: "Bearer aot_" + "z".repeat(43) } });
    assert.equal(wrong.status, 401, "the edge's own refusal, passed back");
    assert.equal(wrong.headers["www-authenticate"], "Bearer");
  } finally { await w.close(); }
});

test("mutual TLS: only the tunnel's client certificate completes the handshake; Host stays the public host end to end", async () => {
  const w = await world();
  try {
    await assert.rejects(w.send({ tlsOptions: { cert: undefined, key: undefined } }), "no client certificate");
    await assert.rejects(w.send({ tlsOptions: { cert: w.tls.stranger.cert, key: w.tls.stranger.key } }), "a stranger's certificate");
    assert.equal(w.edge.seen.length, 0, "nothing reached the edge");
    const ok = await w.send({ tlsOptions: { cert: w.tls.tunnel.cert, key: w.tls.tunnel.key } });
    assert.equal(ok.status, 200);
    assert.equal(w.edge.seen[0].headers.host, HOST, "the server certificate names the public host; Host is not rewritten");
    // Direct startRelay callers cannot skip the env parser; verify no socket ever appears for missing or invalid CA.
    const config = loadRelayConfig({ ...w.env, CONNECTOR_RELAY_LISTEN: join(w.dir, "relay", "unopened.sock") });
    for (const [clientCaPath, reason] of [[undefined,"client_ca"],[null,"client_ca"],["relative.pem","client_ca"],
      [join(w.dir,"absent.pem"),"client_ca_unsafe"],[w.tls.certPath,"client_ca_invalid"]]) {
      await assert.rejects(startRelay({ ...config, clientCaPath }), { reason });
      const { lstat } = await import("node:fs/promises");
      await assert.rejects(lstat(config.listen.path), { code: "ENOENT" }, "listener was not opened");
    }
    assert.equal(w.edge.seen.length, 1, "failed starts forwarded nothing");
  } finally { await w.close(); }
  assert.throws(() => loadRelayConfig({ CONNECTOR_RELAY_ENABLED: "true", CONNECTOR_RELAY_LISTEN: "127.0.0.1:8443", CONNECTOR_RELAY_TLS_CERT: "/t/c",
    CONNECTOR_RELAY_TLS_KEY: "/t/k", CONNECTOR_RELAY_EDGE_SOCKET: "/e/edge.sock", CONNECTOR_RELAY_PUBLIC_HOST: HOST, CONNECTOR_RELAY_CONTROL: "/c",
    CONNECTOR_RELAY_CLIENT_CA: "ca.pem" }), { reason: "client_ca" });
});

test("QA: duplicate forwarded headers, Connection nominations, Upgrade, and GET/DELETE bodies are refused before the edge", async () => {
  const w = await world({ oauth: true });
  try {
    const raw = (method, path, extra, body = "") => w.send({ method, path, body, rawHeaders: ["host", HOST, "content-length",
      String(Buffer.byteLength(body)), ...extra] });
    for (const [method, path, extra, body, why] of [
      ["POST", "/mcp", ["accept", "application/json", "accept", "text/event-stream"], "{}", "duplicate Accept"],
      ["POST", "/mcp", ["content-type", "application/json", "content-type", "text/plain"], "{}", "duplicate Content-Type"],
      ["POST", "/mcp", ["mcp-session-id", "a", "mcp-session-id", "b"], "{}", "duplicate session"],
      ["POST", "/mcp", ["x-forwarded-for", "1.1.1.1", "x-forwarded-for", "2.2.2.2"], "{}", "duplicate forwarding header"],
      ["POST", "/mcp", ["connection", "authorization", "authorization", `Bearer ${BEARER}`], "{}", "Authorization nominated hop-by-hop"],
      ["POST", "/mcp", ["connection", "keep-alive, mcp-session-id"], "{}", "session nominated hop-by-hop"],
      ["POST", "/mcp", ["upgrade", "websocket", "connection", "upgrade"], "{}", "upgrade"],
      ["DELETE", "/mcp", [], "abcde", "DELETE with a body"],
      ["GET", "/authorize?client_id=x", [], "abc", "GET with a body"],
    ]) assert.equal((await raw(method, path, extra, body)).status, 400, why);
    assert.equal(w.edge.seen.length, 0, "nothing reached the edge");
    assert.equal((await raw("POST", "/mcp", ["connection", "close"], "{}")).status, 200, "Connection: close is fine");
    assert.equal((await raw("DELETE", "/mcp", [])).status, 200, "DELETE without a body");
  } finally { await w.close(); }
});

test("QA: after sending, a reset, oversized answer, deadline or kill is an unknown outcome for every change, GET /authorize included", async () => {
  const w = await world({ oauth: true });
  try {
    const big = "x".repeat(RELAY_LIMITS.maxResponseBytes + 1);
    w.edge.behaviour.body = big;
    assert.equal((await w.send({ method: "GET", path: "/authorize?client_id=x", body: "" })).status, 504, "GET /authorize makes a pending challenge");
    assert.equal((await w.send({ path: "/token", body: "a=b" })).status, 504);
    assert.equal((await w.send({ method: "DELETE", body: "" })).status, 504);
    assert.equal((await w.send({ method: "GET", path: "/.well-known/oauth-authorization-server", body: "" })).status, 502, "a read fails plainly");
    w.edge.behaviour.body = "{}";
    // The edge receives the request, then the connection breaks before any answer.
    w.edge.behaviour.reset = true;
    const before = w.edge.seen.length;
    assert.equal((await w.send({ body: "{}" })).status, 504, "reset after sending a change");
    assert.equal(w.edge.seen.length, before + 1, "the edge did receive it");
    assert.equal((await w.send({ method: "GET", path: "/.well-known/oauth-authorization-server", body: "" })).status, 502, "a read");
    assert.equal(w.edge.seen.length, before + 2, "no retry");
    assert.ok(w.log.some(entry => entry.reason === "outcome_unknown"));
  } finally { await w.close(); }
});

test("QA: TLS files through a linked parent, a world-writable directory, a hard link or a link are refused; so is an unsafe edge path", async () => {
  const dir = await tempDir("relay-paths-");
  try {
    const tls = await pki(dir);
    await readTlsFiles(tls);
    const linked = join(dir, "linked");
    await symlink(dir, linked);
    await assert.rejects(readTlsFiles({ ...tls, keyPath: join(linked, "relay.key") }), { reason: "tls_key_unsafe" }, "linked parent");
    await mkdir(join(dir, "sub"), { mode: 0o700 });
    await writeFile(join(dir, "sub", "k.pem"), await readFile(tls.keyPath), { mode: 0o600 });
    await readTlsFiles({ ...tls, keyPath: join(dir, "sub", "k.pem") });
    await assert.rejects(readTlsFiles({ ...tls, keyPath: join(linked, "sub", "k.pem") }), { reason: "tls_key_unsafe" },
      "a link further up the path, with a real parent directory");
    const open = join(dir, "open");
    await mkdir(open);
    await chmod(open, 0o777);
    await writeFile(join(open, "k.pem"), await readFile(tls.keyPath), { mode: 0o600 });
    await assert.rejects(readTlsFiles({ ...tls, keyPath: join(open, "k.pem") }), { reason: "tls_key_unsafe" }, "world-writable directory");
    await link(tls.keyPath, join(dir, "hard.key"));
    await assert.rejects(readTlsFiles(tls), { reason: "tls_key_unsafe" }, "a key with a second hard link");
    await rm(join(dir, "hard.key"));
    await symlink(tls.keyPath, join(dir, "sym.key"));
    await assert.rejects(readTlsFiles({ ...tls, keyPath: join(dir, "sym.key") }), { reason: "tls_key_unsafe" }, "the key itself a link");
    // Edge socket and control directory.
    const edgeDir = join(dir, "edge"), control = join(dir, "control");
    await mkdir(edgeDir, { mode: 0o700 });
    await mkdir(control, { mode: 0o700 });
    const edge = await fakeEdge(edgeDir);
    try {
      await checkEdgePaths({ edgeSocket: edge.socketPath, controlDir: control });
      await chmod(edge.socketPath, 0o666);
      await assert.rejects(checkEdgePaths({ edgeSocket: edge.socketPath, controlDir: control }), { reason: "edge_socket_unsafe" });
      await chmod(edge.socketPath, 0o600);
      await chmod(edgeDir, 0o750);
      await assert.rejects(checkEdgePaths({ edgeSocket: edge.socketPath, controlDir: control }), { reason: "edge_socket_dir" });
      await chmod(edgeDir, 0o700);
      await writeFile(join(edgeDir, "file.sock"), "");
      await chmod(join(edgeDir, "file.sock"), 0o600);
      await assert.rejects(checkEdgePaths({ edgeSocket: join(edgeDir, "file.sock"), controlDir: control }), { reason: "edge_socket_unsafe" },
        "not a socket");
      await chmod(control, 0o777);
      await assert.rejects(checkEdgePaths({ edgeSocket: edge.socketPath, controlDir: control }), { reason: "control_dir" });
      await chmod(control, 0o700);
      await symlink(control, join(dir, "control-link"));
      await assert.rejects(checkEdgePaths({ edgeSocket: edge.socketPath, controlDir: join(dir, "control-link") }), { reason: "control_dir" });
      await assert.rejects(checkEdgePaths({ edgeSocket: edge.socketPath, controlDir: control }, { uid: 12345 }), { reason: "edge_socket_dir" });
    } finally { await edge.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("QA: the server bounds admission before reading a body, times out a silent handshake, and frees an aborted request", async () => {
  const dir = await tempDir("relay-server-");
  const tls = await pki(dir);
  let hold;
  const waiting = new Promise(ok => { hold = ok; });
  const handler = { handle: async () => { await waiting; return { status: 200, headers: {}, body: Buffer.from("{}") }; } };
  const limits = { ...RELAY_LIMITS, maxInFlight: 1, handshakeTimeoutMs: 200, bodyTimeoutMs: 300 };
  const material = { key: await readFile(tls.keyPath), cert: await readFile(tls.certPath), handler, limits };
  assert.throws(() => createRelayServer(material), { reason: "client_ca_invalid" });
  assert.throws(() => createRelayServer({ ...material, clientCa: Buffer.alloc(0) }), { reason: "client_ca_invalid" });
  const server = createRelayServer({ ...material, clientCa: await readFile(tls.clientCaPath) });
  await new Promise(ok => server.listen(0, "127.0.0.1", ok));
  const port = server.address().port;
  const post = (body, headers = {}) => new Promise((ok, fail) => {
    const req = httpsRequest({ host: "127.0.0.1", port, method: "POST", path: "/mcp", servername: HOST, ca: tls.ca, cert: tls.tunnel.cert, key: tls.tunnel.key, agent: false,
      headers: { host: HOST, "content-length": String(Buffer.byteLength(body)), ...headers } }, res => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => ok({ status: res.statusCode }));
    });
    req.on("error", fail);
    req.end(body);
  });
  try {
    assert.equal(server.maxConnections, RELAY_LIMITS.maxConnections);
    const first = post("{}");
    await new Promise(r => setTimeout(r, 100));
    assert.equal((await post("x".repeat(1000))).status, 503, "refused at once while one request is in flight; its body is not read");
    hold();
    assert.equal((await first).status, 200);
    // A TCP peer that never starts TLS is closed after the handshake deadline.
    const closed = await new Promise(ok => {
      const socket = netConnect(port, "127.0.0.1");
      const started = Date.now();
      socket.on("close", () => ok(Date.now() - started));
      socket.on("error", () => {});
    });
    assert.ok(closed < 3000, "closed after " + closed + " ms");
    // A body that starts and then stalls: the request is freed and the next one is admitted.
    await new Promise(ok => {
      const socket = tlsConnect({ host: "127.0.0.1", port, servername: HOST, ca: tls.ca, cert: tls.tunnel.cert, key: tls.tunnel.key }, () => {
        socket.write(`POST /mcp HTTP/1.1\r\nhost: ${HOST}\r\ncontent-length: 100\r\n\r\nabc`);
      });
      socket.on("close", ok);
      socket.on("error", () => {});
    });
    assert.equal(server.stats().active, 0, "the stalled request no longer counts");
    assert.equal((await post("{}")).status, 200);
  } finally {
    await new Promise(ok => { server.close(() => ok()); server.closeAllConnections?.(); });
    await rm(dir, { recursive: true, force: true });
  }
});

test("A2.2: a sent change stays an unknown outcome when the kill switch engages after the failure", async () => {
  for (const failure of ["reset", "too_large", "timeout"]) {
    let kill = false;
    const forward = async () => {
      kill = true; // the kill lands while the request is at the edge
      const code = { reset: "ECONNRESET", too_large: "E_RELAY_TOO_LARGE", timeout: "E_RELAY_TIMEOUT" }[failure];
      throw Object.assign(new Error(failure), { code });
    };
    const handler = createRelayHandler({ publicHost: HOST, killSwitch: () => kill, forward });
    const answer = await handler.handle({ method: "POST", path: "/mcp", rawHeaders: ["host", HOST, "content-length", "2"], body: Buffer.from("{}") });
    assert.deepEqual([answer.status, JSON.parse(answer.body).error], [504, "Outcome unknown"], failure);
  }
  // Through the real listener too: the edge resets after receiving, and the kill file appears at the same moment.
  const w = await world();
  try {
    w.edge.behaviour.reset = true;
    const original = w.edge.seen.push.bind(w.edge.seen);
    w.edge.seen.push = item => { writeFile(join(w.control, "kill"), "").catch(() => {}); return original(item); };
    const answer = await w.send({ body: "{}" });
    assert.equal(answer.status, 504);
    assert.equal(w.edge.seen.length, 1, "forwarded once, no retry");
  } finally { await w.close(); }
});

test("A2.2: an owner-only directory under a writable non-sticky ancestor is refused; a sticky one (like /tmp) is fine", async () => {
  const dir = await tempDir("relay-ancestor-");
  let edge;
  try {
    const open = join(dir, "open"), control = join(dir, "control");
    await mkdir(open);
    await chmod(open, 0o777); // writable by anyone, no sticky bit
    await mkdir(join(open, "edge"), { mode: 0o700 });
    await mkdir(control, { mode: 0o700 });
    edge = await fakeEdge(join(open, "edge"));
    await assert.rejects(checkEdgePaths({ edgeSocket: edge.socketPath, controlDir: control }), { reason: "edge_socket_dir" });
    await chmod(open, 0o1777); // the same, with the sticky bit: nobody else can rename our entry
    assert.equal(typeof await checkEdgePaths({ edgeSocket: edge.socketPath, controlDir: control }), "string");
    await chmod(open, 0o777);
    const tls = await pki(join(dir, "control"));
    await mkdir(join(open, "tls"), { mode: 0o700 });
    await writeFile(join(open, "tls", "k.pem"), await readFile(tls.keyPath), { mode: 0o600 });
    await assert.rejects(readTlsFiles({ ...tls, keyPath: join(open, "tls", "k.pem") }), { reason: "tls_key_unsafe" }, "TLS key under it");
  } finally {
    await edge?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("A2.2: replacing the edge socket or its directory after start, even as the same user, is refused with nothing sent", async () => {
  const w = await world();
  let replacement;
  try {
    assert.equal((await w.send({ body: "{}" })).status, 200);
    const edgeDir = join(w.dir, "edge");
    await rename(edgeDir, join(w.dir, "edge-old"));
    await mkdir(edgeDir, { mode: 0o700 });
    replacement = await fakeEdge(edgeDir); // same path, same user, 0600: only its identity differs
    const answer = await w.send({ headers: { authorization: `Bearer ${BEARER}` } });
    assert.deepEqual([answer.status, JSON.parse(answer.body).error], [503, "Unavailable"]);
    assert.equal(replacement.seen.length, 0, "the bearer never reached the replacement");
    assert.ok(w.log.some(entry => entry.reason === "edge_rebound"));
  } finally {
    await replacement?.close();
    await w.close();
  }
  // The socket's own metadata changed after start (even a chmod to the same mode): refused.
  const u = await world();
  try {
    await new Promise(r => setTimeout(r, 20));
    await chmod(u.edge.socketPath, 0o600);
    assert.equal((await u.send({ body: "{}" })).status, 503);
    assert.equal(u.edge.seen.length, 0);
  } finally { await u.close(); }
  // Only the socket replaced, in the same directory: also refused.
  const v = await world();
  let second;
  try {
    const edgeDir = join(v.dir, "edge");
    await v.edge.close(); // removes the socket file
    second = await fakeEdge(edgeDir);
    assert.equal((await v.send({ body: "{}" })).status, 503);
    assert.equal(second.seen.length, 0);
  } finally {
    await second?.close();
    await v.close().catch(() => {});
  }
});

test("actual Worker -> mTLS relay -> real OAuth edge: only genuine same-origin consent, token and MCP browser site evidence denied", async()=>{
 const w=await world({oauth:true,real:true});const origin="https://"+HOST;
 const bindingCalls=[];
 try{
  const binding={fetch:async req=>{
   const u=new URL(req.url),headers=Object.fromEntries(req.headers);bindingCalls.push(headers);
   const body=req.body?Buffer.from(await req.arrayBuffer()).toString("utf8"):"";
   const res=await w.send({method:req.method,path:u.pathname+u.search,headers,body});
   return new Response([204,205,304].includes(res.status)?null:res.body,{status:res.status,headers:res.headers});
  }};
  const env={INGRESS_ENABLED:"true",INGRESS_PUBLIC_HOST:HOST,INGRESS_OAUTH:"true",EDGE:binding};
  const get=path=>handleIngress(new Request(origin+path),env);
  const post=(path,fields,extra={})=>{
   const body=typeof fields==="string"?fields:new URLSearchParams(fields).toString();
   return handleIngress(new Request(origin+path,{method:"POST",body,headers:{"content-type":typeof fields==="string"?"application/json":"application/x-www-form-urlencoded","content-length":String(Buffer.byteLength(body)),...extra}}),env);
  };
  const verifier="v".repeat(43),challenge=createHash("sha256").update(verifier).digest("base64url");
  const query="/authorize?"+new URLSearchParams({client_id:w.edge.clientId,response_type:"code",redirect_uri:CLAUDE_HOSTED_REDIRECT_URI,
   code_challenge:challenge,code_challenge_method:"S256",state:"fictional-state",resource:origin+"/mcp"}).toString();
  const page=await get(query);assert.equal(page.status,200);assert.equal(page.headers.get("referrer-policy"),"same-origin");
  const html=await page.text();
  assert.deepEqual(html.match(/<meta name="referrer" content="[^"]+">/g),['<meta name="referrer" content="same-origin">']);
  const id=/name="request" value="([A-Za-z0-9_-]{22})"/.exec(html)?.[1];assert.ok(id);
  const fields={request:id,pairing_code:w.edge.pairingCode};
  for(const headers of [{},{origin:"null"},{"origin":"https://cross.invalid"},{"origin":origin,"sec-fetch-site":"cross-site"},{"origin":origin,"sec-fetch-site":"same-site"}]){
   const denied=await post("/authorize",fields,headers);assert.equal(denied.status,403);assert.equal(denied.headers.get("referrer-policy"),"no-referrer");
   assert.equal(denied.headers.get("location"),null);
   assert.deepEqual((await denied.text()).match(/<meta name="referrer" content="[^"]+">/g),['<meta name="referrer" content="no-referrer">']);
  }
  const accepted=await post("/authorize",fields,{origin,"sec-fetch-site":"same-origin",referer:origin+"/never-forward"});
  assert.equal(accepted.status,302);assert.equal(accepted.headers.get("referrer-policy"),"no-referrer");
  assert.equal(bindingCalls.at(-1).origin,origin);assert.equal(bindingCalls.at(-1)["sec-fetch-site"],"same-origin");assert.equal(bindingCalls.at(-1).referer,undefined);
  const location=new URL(accepted.headers.get("location"));assert.equal(location.origin+location.pathname,CLAUDE_HOSTED_REDIRECT_URI);
  const code=location.searchParams.get("code");assert.ok(code);
  const grant={grant_type:"authorization_code",client_id:w.edge.clientId,redirect_uri:CLAUDE_HOSTED_REDIRECT_URI,code,code_verifier:verifier};
  assert.equal((await post("/token",grant,{origin})).status,400);
  assert.equal(bindingCalls.at(-1).origin,origin);
  for(const site of ["cross-site","same-site","same-origin","none","unknown",""]){
   assert.equal((await post("/token",grant,{"sec-fetch-site":site})).status,400);
   assert.equal(bindingCalls.at(-1)["sec-fetch-site"],site);
  }
  // Actual Node Fetch generates Sec-Fetch-Mode: cors, not Sec-Fetch-Site.
  // Loopback bridge only translates the fictional public Host to this Worker fixture.
  const fromNode=async(path,body,headers)=>{
   const server=createServer(async(req,res)=>{
    try{
     assert.equal(req.headers["sec-fetch-mode"],"cors");
     assert.equal(req.headers["sec-fetch-site"],undefined);
     assert.equal(req.headers.origin,undefined);
     const chunks=[];for await(const chunk of req)chunks.push(chunk);
     const forwarded=new Headers(req.headers);forwarded.delete("host");
     const result=await handleIngress(new Request(origin+req.url,{method:req.method,headers:forwarded,body:Buffer.concat(chunks)}),env);
     res.writeHead(result.status,Object.fromEntries(result.headers));res.end(Buffer.from(await result.arrayBuffer()));
    }catch{res.writeHead(500);res.end("fixture refused");}
   });
   await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
   try{
    const result=await fetch("http://127.0.0.1:"+server.address().port+path,{method:"POST",headers,body,redirect:"manual"});
    return {status:result.status,body:await result.text()};
   }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  };
  const token=await fromNode("/token",new URLSearchParams(grant).toString(),{"content-type":"application/x-www-form-urlencoded"});
  assert.equal(token.status,200);assert.equal(JSON.parse(token.body).access_token,BEARER);
  const initialize=JSON.stringify({jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:GATEWAY_PROTOCOL_VERSIONS.at(-1),capabilities:{},clientInfo:{name:"fixture",version:"1"}}});
  const auth={authorization:"Bearer "+BEARER,accept:"application/json, text/event-stream"};
  assert.equal((await post("/mcp",initialize,{...auth,origin})).status,403);
  for(const site of ["cross-site","same-site","same-origin","none","unknown",""]){
   assert.equal((await post("/mcp",initialize,{...auth,"sec-fetch-site":site})).status,403);
   assert.equal(bindingCalls.at(-1)["sec-fetch-site"],site);
  }
  assert.equal((await fromNode("/mcp",initialize,{...auth,"content-type":"application/json"})).status,200);
 }finally{await w.close();}
});

test("relay rejects raw and comma-joined duplicate security headers, route-specific forwarding",async()=>{
 const w=await world({oauth:true});try{
  for(const header of ["Origin","Sec-Fetch-Site"]){
   const raw=["Host",HOST,"Content-Type","application/x-www-form-urlencoded","Content-Length","2",header,"same-origin",header,"same-origin"];
   assert.equal((await w.send({path:"/authorize",rawHeaders:raw,body:"{}"})).status,400);
   assert.equal((await w.send({path:"/authorize",headers:{[header]:"same-origin, same-origin"},body:"{}"})).status,400);
  }
  assert.equal(w.edge.seen.length,0);
  for(const [path,site] of [["/authorize","same-origin"],["/token","same-origin"],["/mcp","same-origin"]]){
   assert.equal((await w.send({path,headers:{origin:"https://"+HOST,"sec-fetch-site":"same-origin",referer:"https://"+HOST+"/private"},body:"{}"})).status,200);
   const forwarded=w.edge.seen.at(-1).headers;assert.equal(forwarded.origin,"https://"+HOST);assert.equal(forwarded["sec-fetch-site"],site);assert.equal(forwarded.referer,undefined);
  }
 }finally{await w.close();}
});
