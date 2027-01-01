// Offline checks of the default-off host-only preview adapter. Every server and
// client here uses Unix sockets in a temporary directory: no TCP port is opened,
// nothing reaches the host's network, and no login exists.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { Socket, createConnection } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RESERVED_PORTS, createPreviewHandler, createPreviewServer, ownAddresses, previewListenAddress, previewPort, runPreview,
  startAccountRelay, startPreview } from "./account-preview.mjs";
import { startPreviewRelay } from "./account.mjs";
import { layout } from "./layout.mjs";
import { listenOnSocket } from "./link.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const PORT = 18790, ACCOUNT = 8090;
const HOST = `127.0.0.1:${PORT}`, ORIGIN = `http://${HOST}`;
const scratch = () => mkdtempSync(join(tmpdir(), "preview-test-"));
const code = fn => { try { fn(); return "ok"; } catch (error) { return error.code; } };
const acode = async promise => { try { await promise; return "ok"; } catch (error) { return error.code; } };

/** A fake Account server on a Unix socket: echoes what it received and sets a __Host- Secure cookie. */
async function fakeAccount(socketPath) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; }).on("end", () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      const headers = { "Content-Type": "application/json",
        "Set-Cookie": ["__Host-office-account-test=abc; Path=/; Max-Age=60; Secure; HttpOnly; SameSite=Lax"] };
      if (req.url === "/redirect") headers.Location = `http://127.0.0.1:${ACCOUNT}/account`;
      if (req.url === "/elsewhere") headers.Location = "https://example.invalid/x";
      if (req.url.startsWith("/echo/")) headers["X-Echo"] = req.url;
      res.writeHead(req.url.startsWith("/redirect") || req.url === "/elsewhere" ? 303 : 200, headers);
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await listenOnSocket(server, socketPath);
  return { seen, close: () => new Promise(resolve => server.close(resolve)) };
}

/** Sends one raw request to a Unix socket HTTP server, with exactly the headers given. */
function send(socketPath, { method = "GET", path = "/account", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method, path, headers, setHost: false, agent: false }, res => {
      let text = "";
      res.on("data", chunk => { text += chunk; }).on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on("error", reject);
    if (body !== undefined) req.end(body); else req.end();
  });
}

/**
 * Sends raw bytes and reads whatever comes back until the server closes, so a refusal is read the same way on
 * every platform. Write errors (EPIPE, ECONNRESET) after the server has answered are expected and ignored; the
 * body of a refused request is never sent, so the server never closes in the middle of it.
 */
function raw(socketPath, text) {
  return new Promise(resolve => {
    const socket = createConnection({ path: socketPath });
    let answer = "";
    const done = () => resolve({ status: Number(/^HTTP\/1\.1 (\d{3}) /.exec(answer)?.[1] ?? 0), answer });
    socket.on("data", chunk => { answer += chunk; });
    socket.on("error", () => {});
    socket.on("close", done);
    socket.setTimeout(5000, () => socket.destroy());
    socket.write(text);
  });
}
const head = (line, headers) => `${line}\r\n${headers.map(header => header + "\r\n").join("")}\r\n`;

async function world(options = {}) {
  const dir = scratch();
  const account = await fakeAccount(join(dir, "account", "http.sock"));
  const handler = createPreviewHandler({ enabled: true, port: PORT, upstream: { socketPath: join(dir, "account", "http.sock"), port: ACCOUNT }, ...options });
  const front = createPreviewServer(handler);
  const frontSocket = join(dir, "front", "preview.sock");
  await listenOnSocket(front, frontSocket);
  return { account, frontSocket, upstreamSocket: join(dir, "account", "http.sock"), close: async () => { await new Promise(resolve => front.close(resolve)); await account.close(); } };
}

test("the port is explicit, unprivileged and never a reserved one; the address is never a wildcard", () => {
  assert.equal(previewPort(PORT), PORT);
  assert.equal(previewPort(String(PORT)), PORT);
  for (const bad of [undefined, "", 0, 80, 1023, 65536, "18790x", "0018790", 18790.5, ...RESERVED_PORTS, ...RESERVED_PORTS.map(String)]) {
    assert.equal(code(() => previewPort(bad)), "E_PREVIEW_PORT", String(bad));
  }
  assert.equal(previewListenAddress("127.0.0.1"), "127.0.0.1");
  assert.equal(previewListenAddress("::1"), "::1");
  assert.equal(previewListenAddress("172.30.0.5", { interfaceAddress: "172.30.0.5" }), "172.30.0.5");
  assert.equal(code(() => previewListenAddress("0.0.0.0", { interfaceAddress: "0.0.0.0" })), "E_PREVIEW_ADDRESS");
  assert.equal(code(() => previewListenAddress("::", { interfaceAddress: "::" })), "E_PREVIEW_ADDRESS");
  for (const bad of ["0.0.0.0", "::", "000.0.0.0", "192.168.1.20", "10.0.0.2", "localhost", "", undefined, "172.30.0.6"]) {
    assert.equal(code(() => previewListenAddress(bad, { interfaceAddress: "172.30.0.5" })), "E_PREVIEW_ADDRESS", String(bad));
  }
});

test("off unless enabled exactly, and a port and a safe address are required before anything listens", async () => {
  const upstream = { socketPath: "/nonexistent/http.sock", port: ACCOUNT };
  // Every call passes the Unix-socket seam, so even a broken check could never bind a TCP port here.
  const seam = join(scratch(), "never.sock");
  const startPreviewSafely = async options => { const started = await startPreview({ ...options, listen: [seam] }); await started.close(); return started; };
  for (const env of [{}, { AI_OFFICE_ACCOUNT_PREVIEW_ENABLED: "false", AI_OFFICE_ACCOUNT_PREVIEW_PORT: "18790" },
    { AI_OFFICE_ACCOUNT_PREVIEW_ENABLED: "1", AI_OFFICE_ACCOUNT_PREVIEW_PORT: "18790" }]) {
    assert.equal(await acode(startPreviewSafely({ env, listenAddress: "127.0.0.1", upstream })), "E_PREVIEW_DISABLED");
  }
  assert.equal(await acode(startPreviewSafely({ env: { AI_OFFICE_ACCOUNT_PREVIEW_ENABLED: "true" }, listenAddress: "127.0.0.1", upstream })), "E_PREVIEW_PORT");
  assert.equal(await acode(startPreviewSafely({ env: { AI_OFFICE_ACCOUNT_PREVIEW_ENABLED: "true", AI_OFFICE_ACCOUNT_PREVIEW_PORT: "8787" },
    listenAddress: "127.0.0.1", upstream })), "E_PREVIEW_PORT");
  assert.equal(await acode(startPreviewSafely({ env: { AI_OFFICE_ACCOUNT_PREVIEW_ENABLED: "true", AI_OFFICE_ACCOUNT_PREVIEW_PORT: "18790" },
    listenAddress: "0.0.0.0", upstream })), "E_PREVIEW_ADDRESS");
  // Enabled, through the Unix-socket test seam only.
  const dir = scratch();
  const started = await startPreview({ env: { AI_OFFICE_ACCOUNT_PREVIEW_ENABLED: "true", AI_OFFICE_ACCOUNT_PREVIEW_PORT: "18790" },
    listenAddress: "127.0.0.1", upstream, listen: [join(dir, "p.sock")] });
  assert.deepEqual([started.port, started.address], [PORT, "127.0.0.1"]);
  await started.close();
  const off = createPreviewServer(createPreviewHandler({ enabled: false, port: PORT, upstream }));
  await listenOnSocket(off, join(dir, "off", "p.sock"));
  assert.equal((await send(join(dir, "off", "p.sock"), { headers: { host: HOST } })).status, 404);
  await new Promise(resolve => off.close(resolve));
});

test("only the exact loopback Host and Origin pass; Host and Origin are rewritten; cookies pass unchanged", async () => {
  const w = await world();
  try {
    const ok = await send(w.frontSocket, { headers: { host: HOST, "sec-fetch-site": "none", cookie: "__Host-office-account-test=abc",
      "x-forwarded-for": "10.0.0.9", forwarded: "for=10.0.0.9", "x-forwarded-host": "evil.invalid" } });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.headers["set-cookie"], ["__Host-office-account-test=abc; Path=/; Max-Age=60; Secure; HttpOnly; SameSite=Lax"]);
    const [first] = w.account.seen;
    assert.equal(first.headers.host, `127.0.0.1:${ACCOUNT}`);
    assert.equal(first.headers.cookie, "__Host-office-account-test=abc");
    for (const dropped of ["x-forwarded-for", "forwarded", "x-forwarded-host", "origin"]) assert.equal(first.headers[dropped], undefined, dropped);
    const post = await send(w.frontSocket, { method: "POST", path: "/auth/logout", body: "{}", headers: { host: HOST, origin: ORIGIN,
      "content-type": "application/json", "content-length": "2", "sec-fetch-site": "same-origin", "x-account-csrf": "c" } });
    assert.equal(post.status, 200);
    assert.equal(w.account.seen[1].headers.origin, `http://127.0.0.1:${ACCOUNT}`);
    assert.equal(w.account.seen[1].body, "{}");
    assert.equal(w.account.seen[1].headers["x-account-csrf"], "c");
    const claim = await send(w.frontSocket, { method: "POST", path: "/auth/local-claim", body: "{}", headers: { host: HOST, origin: ORIGIN,
      "content-type": "application/json", "content-length": "2", "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty", "x-account-claim": "1" } });
    assert.equal(claim.status, 200);
    assert.equal(w.account.seen[2].headers["x-account-claim"], "1");
    // Plain refusals through a normal client: no body is sent with any of them.
    const seenBefore = w.account.seen.length;
    for (const [label, req, status] of [
      ["localhost Host", { headers: { host: `localhost:${PORT}` } }, 421],
      ["LAN Host", { headers: { host: `192.168.1.20:${PORT}` } }, 421],
      ["other port", { headers: { host: "127.0.0.1:18791" } }, 421],
      ["Account port", { headers: { host: `127.0.0.1:${ACCOUNT}` } }, 421],
      ["foreign Origin", { headers: { host: HOST, origin: "http://127.0.0.1:18791" } }, 403],
      ["https Origin", { headers: { host: HOST, origin: `https://${HOST}` } }, 403],
      ["null Origin", { headers: { host: HOST, origin: "null" } }, 403],
      ["cross-site fetch", { headers: { host: HOST, "sec-fetch-site": "cross-site" } }, 403],
      ["same-site fetch", { headers: { host: HOST, "sec-fetch-site": "same-site" } }, 403],
    ]) assert.equal((await send(w.frontSocket, req)).status, status, label);
    assert.equal(w.account.seen.length, seenBefore, "no refused request reached the Account server");
  } finally {
    await w.close();
  }
});

test("raw framing attacks are refused before the relay: ambiguous, chunked, Expect, bodies on GET, bad paths", async () => {
  const w = await world();
  try {
    const H = `Host: ${HOST}`, O = `Origin: ${ORIGIN}`;
    const cases = [
      ["POST without Origin", head("POST /auth/logout HTTP/1.1", [H, "Content-Length: 2"]), [403]],
      ["PUT", head("PUT /account HTTP/1.1", [H, O, "Content-Length: 0"]), [405]],
      ["too large (headers only, body never sent)", head("POST /auth/logout HTTP/1.1", [H, O, "Content-Length: 70000"]), [413]],
      ["POST without length", head("POST /auth/logout HTTP/1.1", [H, O]), [411]],
      ["chunked POST", head("POST /auth/logout HTTP/1.1", [H, O, "Transfer-Encoding: chunked"]) + "2\r\n{}\r\n0\r\n\r\n", [400]],
      ["chunked GET", head("GET /account HTTP/1.1", [H, "Transfer-Encoding: chunked"]) + "0\r\n\r\n", [400]],
      ["gzip transfer coding", head("POST /auth/logout HTTP/1.1", [H, O, "Transfer-Encoding: gzip, chunked"]) + "0\r\n\r\n", [400]],
      ["CL and TE together", head("POST /auth/logout HTTP/1.1", [H, O, "Content-Length: 2", "Transfer-Encoding: chunked"]) + "0\r\n\r\n", [400]],
      ["two Content-Lengths, same value", head("POST /auth/logout HTTP/1.1", [H, O, "Content-Length: 2", "Content-Length: 2"]) + "{}", [400]],
      ["two Content-Lengths, different", head("POST /auth/logout HTTP/1.1", [H, O, "Content-Length: 2", "Content-Length: 3"]) + "{}", [400]],
      ["Content-Length with a sign", head("POST /auth/logout HTTP/1.1", [H, O, "Content-Length: +2"]) + "{}", [400]],
      ["Content-Length with leading zero", head("POST /auth/logout HTTP/1.1", [H, O, "Content-Length: 02"]) + "{}", [400]],
      ["two Hosts", head("GET /account HTTP/1.1", [H, H]), [400]],
      ["two Hosts, one foreign", head("GET /account HTTP/1.1", [H, "Host: 127.0.0.1:18791"]), [400]],
      ["two Origins", head("POST /auth/logout HTTP/1.1", [H, O, O, "Content-Length: 0"]), [400]],
      ...["X-Account-Claim", "X-Account-CSRF", "Sec-Fetch-Mode", "Sec-Fetch-Dest", "Sec-Fetch-User"].map(name =>
        [`two ${name}`, head("POST /auth/logout HTTP/1.1", [H, O, "Content-Length: 0", `${name}: a`, `${name}: b`]), [400]]),
      ["no Host", head("GET /account HTTP/1.1", []), [400]],
      ["HTTP/1.0", head("GET /account HTTP/1.0", [H]), [400]],
      ["Expect 100-continue", head("POST /auth/logout HTTP/1.1", [H, O, "Content-Length: 2", "Expect: 100-continue"]), [417]],
      ["other Expect", head("GET /account HTTP/1.1", [H, "Expect: something"]), [417]],
      ["GET with a body", head("GET /account HTTP/1.1", [H, "Content-Length: 2"]) + "{}", [400]],
      ["HEAD with a body", head("HEAD /account HTTP/1.1", [H, "Content-Length: 2"]) + "{}", [400]],
      ["absolute form", head(`GET http://${HOST}/account HTTP/1.1`, [H]), [400]],
      ["CONNECT (dropped)", head(`CONNECT ${HOST} HTTP/1.1`, [H]), [0]],
      ["asterisk form", head("OPTIONS * HTTP/1.1", [H]), [400, 405]],
      ["double slash", head("GET //evil.invalid/x HTTP/1.1", [H]), [400]],
      ["backslash", head("GET /\\evil.invalid HTTP/1.1", [H]), [400]],
      ["dot segment", head("GET /a/../account HTTP/1.1", [H]), [400]],
      ["encoded dot segment", head("GET /a/%2e%2E/account HTTP/1.1", [H]), [400]],
      ["bad percent escape", head("GET /account%zz HTTP/1.1", [H]), [400]],
      ["non-ASCII path", head("GET /acc\u00e9 HTTP/1.1", [H]), [400]],
      ["fragment", head("GET /account#x HTTP/1.1", [H]), [400]],
      ["overlong path", head(`GET /${"a".repeat(2100)} HTTP/1.1`, [H]), [400]],
      ["upgrade (dropped)", head("GET /account HTTP/1.1", [H, "Connection: Upgrade", "Upgrade: websocket"]), [0]],
      ["header folding", head("GET /account HTTP/1.1", [H, "X-Office-Request: 1", " continued"]), [400]],
      ["bare LF", `GET /account HTTP/1.1\n${H}\n\n`, [0, 400]],
    ];
    for (const [label, text, statuses] of cases) {
      const before = w.account.seen.length;
      const { status } = await raw(w.frontSocket, text);
      assert.ok(statuses.includes(status), `${label}: got ${status}`);
      assert.equal(w.account.seen.length, before, `${label}: must not reach the Account server`);
    }
    // The handler refuses Expect by itself too, even on a plain server that already sent 100 Continue.
    const dir = scratch();
    const plain = createServer(createPreviewHandler({ enabled: true, port: PORT, upstream: { socketPath: w.upstreamSocket, port: ACCOUNT } }));
    await listenOnSocket(plain, join(dir, "plain", "p.sock"));
    try {
      const before = w.account.seen.length;
      const expect = await raw(join(dir, "plain", "p.sock"), head("POST /auth/logout HTTP/1.1", [H, O, "Content-Length: 2", "Expect: 100-continue"]) + "{}");
      assert.match(expect.answer, /HTTP\/1\.1 417 /);
      assert.equal(w.account.seen.length, before, "Expect on a plain server: must not reach the Account server");
    } finally {
      plain.closeAllConnections();
      await new Promise(resolve => plain.close(resolve));
    }
    // A well-formed raw request still works, so the refusals above are not a dead socket.
    assert.equal((await raw(w.frontSocket, head("GET /account HTTP/1.1", [H, "Connection: close"]))).status, 200);
    await sleep(20);
    assert.equal(w.account.seen.length, 1);
  } finally {
    await w.close();
  }
});

test("a Location on the Account origin maps to the preview origin; any other Location passes unchanged", async () => {
  const w = await world();
  try {
    assert.equal((await send(w.frontSocket, { path: "/redirect", headers: { host: HOST } })).headers.location, `${ORIGIN}/account`);
    assert.equal((await send(w.frontSocket, { path: "/elsewhere", headers: { host: HOST } })).headers.location, "https://example.invalid/x");
  } finally {
    await w.close();
  }
});

test("an unreachable Account answers 502 and discloses nothing", async () => {
  const dir = scratch();
  const front = createPreviewServer(createPreviewHandler({ enabled: true, port: PORT, upstream: { socketPath: join(dir, "missing.sock"), port: ACCOUNT } }));
  await listenOnSocket(front, join(dir, "front", "p.sock"));
  const res = await send(join(dir, "front", "p.sock"), { headers: { host: HOST } });
  assert.deepEqual([res.status, res.text], [502, "502"]);
  await new Promise(resolve => front.close(resolve));
});

test("the relay is an owner-only socket piped to the Account server, end to end with the preview", async () => {
  const dir = scratch();
  const account = await fakeAccount(join(dir, "inner", "account.sock"));
  const relaySocket = join(dir, "account-link", "http.sock");
  const relay = await startAccountRelay({ socketPath: relaySocket, targetPort: ACCOUNT,
    connect: () => createConnection({ path: join(dir, "inner", "account.sock") }) });
  assert.equal(statSync(relaySocket).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(relaySocket)).mode & 0o777, 0o700);
  const front = createPreviewServer(createPreviewHandler({ enabled: true, port: PORT, upstream: { socketPath: relaySocket, port: ACCOUNT } }));
  await listenOnSocket(front, join(dir, "front", "p.sock"));
  const res = await send(join(dir, "front", "p.sock"), { headers: { host: HOST, "sec-fetch-site": "none" } });
  assert.equal(res.status, 200);
  assert.equal(account.seen[0].headers.host, `127.0.0.1:${ACCOUNT}`);
  await new Promise(resolve => front.close(resolve));
  await relay.close();
  await account.close();
  await assert.rejects(startAccountRelay({ socketPath: relaySocket, targetPort: 80 }), TypeError);
});

/**
 * Records every outbound connection attempt made while `work` runs. Each must be a Unix socket path; any TCP
 * host or port is refused before it is dialled, so a failure here never reaches a network.
 */
async function noOutbound(work) {
  const attempts = [];
  const original = Socket.prototype.connect;
  Socket.prototype.connect = function (...args) {
    // net.createConnection passes its normalized arguments as one array: [options, callback].
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const options = typeof first === "object" && first !== null ? first : { port: first, host: args[1] };
    attempts.push(typeof options.path === "string" ? { path: options.path } : { host: options.host, port: options.port });
    if (typeof options.path !== "string") {
      process.nextTick(() => this.destroy(Object.assign(new Error("outbound refused by test"), { code: "E_TEST_OUTBOUND" })));
      return this;
    }
    return original.apply(this, args);
  };
  try {
    await work();
  } finally {
    Socket.prototype.connect = original;
  }
  return attempts;
}

/** Fake Account behind the real relay behind the real preview, all on Unix sockets; the relay's dial goes to a socket. */
async function chain(dir) {
  const account = await fakeAccount(join(dir, "inner", "account.sock"));
  const relaySocket = join(dir, "account-link", "http.sock");
  const relay = await startAccountRelay({ socketPath: relaySocket, targetPort: ACCOUNT,
    connect: () => createConnection({ path: join(dir, "inner", "account.sock") }) });
  const front = createPreviewServer(createPreviewHandler({ enabled: true, port: PORT, upstream: { socketPath: relaySocket, port: ACCOUNT } }));
  const frontSocket = join(dir, "front", "p.sock");
  await listenOnSocket(front, frontSocket);
  return { account, relay, relaySocket, frontSocket,
    close: async () => { await new Promise(resolve => front.close(resolve)); await relay.close(); await account.close(); } };
}

test("relay to Account: concurrent requests each get their own answer, and nothing dials anything but a Unix socket", async () => {
  const dir = scratch();
  let results;
  const attempts = await noOutbound(async () => {
    const c = await chain(dir);
    try {
      results = await Promise.all(Array.from({ length: 24 }, (_, n) =>
        send(c.frontSocket, { path: `/echo/${n}`, headers: { host: HOST, "sec-fetch-site": "none" } })));
    } finally {
      await c.close();
    }
  });
  assert.equal(results.length, 24);
  results.forEach((res, n) => {
    assert.equal(res.status, 200, String(n));
    assert.equal(res.headers["x-echo"], `/echo/${n}`, "each answer belongs to its own request");
  });
  assert.ok(attempts.length >= 48, "the preview dialled the relay and the relay dialled the Account socket");
  assert.deepEqual(attempts.filter(attempt => attempt.path === undefined), [], "no TCP connection was attempted");
});

test("relay to Account: the relay dials only the Account server's own loopback port", async () => {
  const dir = scratch();
  const relaySocket = join(dir, "account-link", "http.sock");
  let relay;
  const attempts = await noOutbound(async () => {
    relay = await startAccountRelay({ socketPath: relaySocket, targetPort: ACCOUNT });
    const client = createConnection({ path: relaySocket });
    await new Promise(resolve => client.on("close", resolve).on("error", () => {}));
    await relay.close();
  });
  assert.deepEqual(attempts, [{ path: relaySocket }, { host: "127.0.0.1", port: ACCOUNT }]);
});

test("large Account response reaches a slow preview client intact after upstream EOF", { timeout: 10000 }, async () => {
  const dir = scratch(), body = Buffer.alloc(1024 * 1024, 0x5a);
  const inner = join(dir, "inner", "http.sock"), frontPath = join(dir, "front", "preview.sock");
  const account = createServer((req, res) => {
    res.writeHead(200, { "Content-Length": body.length, Connection: "close" });
    res.end(body);
  });
  await listenOnSocket(account, inner);
  const relayPath = join(dir, "relay", "http.sock");
  const relay = await startAccountRelay({ socketPath: relayPath, targetPort: ACCOUNT, connect: () => createConnection({ path: inner }) });
  const front = createPreviewServer(createPreviewHandler({ enabled: true, port: PORT, upstream: { socketPath: relayPath, port: ACCOUNT } }));
  await listenOnSocket(front, frontPath);
  try {
    const received = await new Promise((resolve, reject) => {
      const req = request({ socketPath: frontPath, path: "/", headers: { Host: HOST }, agent: false, timeout: 5000 }, res => {
        const chunks = [];
        res.on("data", chunk => chunks.push(chunk));
        res.on("aborted", () => reject(new Error("truncated response")));
        res.on("error", reject);
        res.on("end", () => resolve(Buffer.concat(chunks)));
        res.pause();
        setTimeout(() => res.resume(), 150);
      });
      req.on("timeout", () => req.destroy(new Error("response timed out")));
      req.on("error", reject);
      req.end();
    });
    assert.deepEqual(received, body);
  } finally {
    front.closeAllConnections();
    await new Promise(resolve => front.close(resolve));
    await relay.close();
    await new Promise(resolve => account.close(resolve));
  }
});

test("relay to Account: shutdown ends open connections at once, removes the socket, and the preview then answers 502", async () => {
  const dir = scratch();
  const c = await chain(dir);
  const idle = createConnection({ path: c.relaySocket });
  await new Promise(resolve => idle.once("connect", resolve));
  const idleClosed = new Promise(resolve => idle.once("close", resolve));
  idle.on("error", () => {});
  const closed = await Promise.race([c.relay.close().then(() => idleClosed).then(() => "closed"), sleep(2000).then(() => "held")]);
  if (closed !== "closed") idle.destroy();
  assert.equal(closed, "closed", "an idle connection does not hold shutdown");
  assert.throws(() => statSync(c.relaySocket), { code: "ENOENT" });
  assert.equal((await send(c.frontSocket, { headers: { host: HOST } })).status, 502);
  await c.close();
});

/** Leaves a dead socket file at `path`, as a crashed earlier run would: a child listens there and is killed. */
function staleSocket(path) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const script = "const s=require('net').createServer();s.listen(process.argv[1],()=>process.kill(process.pid,'SIGKILL'))";
  spawnSync(process.execPath, ["-e", script, path], { timeout: 10000 });
  assert.equal(statSync(path).isSocket(), true, "the dead socket file stays behind");
}

test("relay to Account: a stale socket from an earlier run is replaced; a file at the path is refused", async () => {
  const dir = scratch();
  const relaySocket = join(dir, "account-link", "http.sock");
  staleSocket(relaySocket);
  const refused = await new Promise(resolve => createConnection({ path: relaySocket }).on("error", error => resolve(error.code)));
  assert.equal(refused, "ECONNREFUSED", "nothing answers on the stale socket");
  const c = await chain(dir); // the relay listens again at the same path
  assert.equal(statSync(c.relaySocket).mode & 0o777, 0o600);
  assert.equal((await send(c.frontSocket, { headers: { host: HOST, "sec-fetch-site": "none" } })).status, 200);
  await c.close();
  const other = join(dir, "taken", "http.sock");
  mkdirSync(dirname(other), { mode: 0o700 });
  writeFileSync(other, "not a socket");
  await assert.rejects(startAccountRelay({ socketPath: other, targetPort: ACCOUNT }), { code: "E_SOCKET_PATH_TAKEN" });
  assert.equal(readFileSync(other, "utf8"), "not a socket", "the file is left as it is");
});

test("the Account role starts the relay only when the preview is enabled exactly", async () => {
  const paths = layout(scratch());
  const calls = [];
  const start = options => { calls.push(options); return { close: async () => {} }; };
  for (const env of [{}, { AI_OFFICE_ACCOUNT_PREVIEW_ENABLED: "false" }, { AI_OFFICE_ACCOUNT_PREVIEW_ENABLED: "TRUE" },
    { AI_OFFICE_ACCOUNT_PREVIEW_ENABLED: "1" }]) assert.equal(await startPreviewRelay({ paths, env, start }), null, JSON.stringify(env));
  assert.deepEqual(calls, []);
  assert.ok(await startPreviewRelay({ paths, env: { AI_OFFICE_ACCOUNT_PREVIEW_ENABLED: "true" }, start }));
  assert.deepEqual(calls, [{ socketPath: paths.accountLink, targetPort: ACCOUNT }]);
});

test("the preview role: refuses before any lookup unless enabled with an explicit port, listens only on its own interface", async () => {
  const root = scratch();
  const paths = layout(root);
  const lookups = [];
  const lookup = async name => { lookups.push(name); return { address: "172.30.0.5", family: 4 }; };
  const ac = new AbortController();
  const run = (env, extra = {}) => acode(runPreview({ signal: ac.signal, say: () => {}, paths, env, lookup,
    interfaces: () => ["172.30.0.5"], listen: [join(root, "never", "p.sock")], ...extra }));
  assert.equal(await run({}), "E_PREVIEW_DISABLED");
  assert.equal(await run({ AI_OFFICE_ACCOUNT_PREVIEW_ENABLED: "true" }), "E_PREVIEW_PORT");
  assert.equal(await run({ AI_OFFICE_ACCOUNT_PREVIEW_ENABLED: "true", AI_OFFICE_ACCOUNT_PREVIEW_PORT: "8765" }), "E_PREVIEW_PORT");
  assert.deepEqual(lookups, [], "no lookup before the switch and the port are checked");
  const enabled = { AI_OFFICE_ACCOUNT_PREVIEW_ENABLED: "true", AI_OFFICE_ACCOUNT_PREVIEW_PORT: "18790" };
  assert.equal(await run(enabled, { interfaces: () => ["172.30.0.9"] }), "E_PREVIEW_ADDRESS", "an address that is not this container's");
  assert.equal(await run(enabled, { lookup: async () => ({ address: "0.0.0.0" }), interfaces: () => ["0.0.0.0"] }), "E_PREVIEW_ADDRESS");
  assert.equal(await run(enabled, { lookup: async () => { throw new Error("no such alias"); } }), "E_PREVIEW_ADDRESS");
  assert.deepEqual(lookups, ["account-preview"]);
  // Enabled, on its own interface (through the Unix-socket seam): ready, then stops when signalled.
  const said = [];
  mkdirSync(join(root, "ok"), { mode: 0o700 });
  let failed;
  const running = runPreview({ signal: ac.signal, say: line => said.push(line), paths, env: enabled, lookup,
    interfaces: () => ["172.30.0.5"], listen: [join(root, "ok", "p.sock")] }).catch(error => { failed = error; });
  for (let n = 0; !said.length && failed === undefined && n < 500; n += 1) await sleep(10);
  assert.equal(failed, undefined);
  assert.deepEqual(said, ["seat_runtime_account_preview_ready"]);
  assert.equal(statSync(paths.ready("account-preview")).isFile(), true);
  ac.abort();
  await running;
  assert.deepEqual(ownAddresses({ lo: [{ family: "IPv4", internal: true, address: "127.0.0.1" }],
    eth0: [{ family: "IPv4", internal: false, address: "172.30.0.5" }, { family: "IPv6", internal: false, address: "fe80::1" }] }), ["172.30.0.5"]);
});

test("compose: the preview is off and publishes nothing by default; only the override binds the host loopback", () => {
  const base = JSON.parse(readFileSync(join(here, "compose.json"), "utf8"));
  const preview = base.services["account-preview"];
  assert.equal(preview.ports, undefined, "the base compose publishes no port");
  assert.equal(JSON.stringify(base).includes("AI_OFFICE_ACCOUNT_PREVIEW_PORT"), false);
  assert.deepEqual(preview.environment, { AI_OFFICE_ACCOUNT_PREVIEW_ENABLED: "false" });
  assert.equal(base.services.account.environment.AI_OFFICE_ACCOUNT_PREVIEW_ENABLED, "false");
  assert.deepEqual(preview.networks, ["preview"]);
  assert.equal(base.networks.preview.internal, true, "without the override the preview network has no way out either");
  assert.deepEqual(preview.volumes, ["account-link:/account-link"]);
  assert.deepEqual(preview.command, ["account-preview"]);
  assert.deepEqual(preview.depends_on, { account: { condition: "service_healthy" } });
  const override = JSON.parse(readFileSync(join(here, "compose.account-preview.json"), "utf8"));
  const port = "${AI_OFFICE_ACCOUNT_PREVIEW_PORT:?set an explicit preview port}";
  const enabled = "${AI_OFFICE_ACCOUNT_PREVIEW_ENABLED:-false}";
  assert.deepEqual(override, {
    services: {
      account: { environment: { AI_OFFICE_ACCOUNT_PREVIEW_ENABLED: enabled } },
      "account-preview": { environment: { AI_OFFICE_ACCOUNT_PREVIEW_ENABLED: enabled, AI_OFFICE_ACCOUNT_PREVIEW_PORT: port },
        ports: [`127.0.0.1:${port}:${port}`] },
    },
    networks: { preview: { internal: false, driver_opts: { "com.docker.network.bridge.enable_ip_masquerade": "false" } } },
  });
  for (const reserved of RESERVED_PORTS) assert.equal(JSON.stringify(override).includes(String(reserved)), false, String(reserved));
  assert.equal(JSON.stringify(override).includes("0.0.0.0"), false);
});

// `docker compose config` only reads the files: it needs no daemon, builds, pulls or binds nothing.
const compose = (files, env) => spawnSync("docker", ["compose", ...files.flatMap(file => ["-f", join(here, file)]), "-p", "preview-fixture",
  "--profile", "seat-test", "--profile", "account", "--profile", "account-preview", "config", "--format", "json"],
{ encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME ?? "/tmp", ...env }, timeout: 30000 });
const hasCompose = spawnSync("docker", ["compose", "version"], { encoding: "utf8" }).status === 0;

test("compose config, offline with a fictional port: merged result binds only 127.0.0.1 and keeps Account private", { skip: !hasCompose }, () => {
  const plain = compose(["compose.json", "compose.account-enabled.json"], {});
  assert.equal(plain.status, 0, plain.stderr);
  const off = JSON.parse(plain.stdout);
  for (const [name, service] of Object.entries(off.services)) assert.equal(service.ports, undefined, name);
  assert.equal(off.networks.preview.internal, true);
  assert.notEqual(compose(["compose.json", "compose.account-preview.json"], {}).status, 0, "no port given: refused");
  const merged = compose(["compose.json", "compose.account-enabled.json", "compose.account-preview.json"],
    { AI_OFFICE_ACCOUNT_PREVIEW_PORT: "18790" });
  assert.equal(merged.status, 0, merged.stderr);
  const on = JSON.parse(merged.stdout);
  assert.deepEqual(on.services["account-preview"].ports, [{ mode: "ingress", host_ip: "127.0.0.1", target: 18790, published: "18790", protocol: "tcp" }]);
  for (const [name, service] of Object.entries(on.services)) if (name !== "account-preview") assert.equal(service.ports, undefined, name);
  assert.equal(on.services["account-preview"].environment.AI_OFFICE_ACCOUNT_PREVIEW_ENABLED, "false", "the override alone still leaves it off");
  assert.deepEqual(Object.keys(on.services.account.networks), ["db"]);
  assert.deepEqual(Object.keys(on.services["account-preview"].networks), ["preview"]);
  assert.equal(on.networks.preview.internal, undefined);
  assert.equal(on.networks.preview.driver_opts["com.docker.network.bridge.enable_ip_masquerade"], "false");
  const both = JSON.parse(compose(["compose.json", "compose.account-enabled.json", "compose.account-preview.json"],
    { AI_OFFICE_ACCOUNT_PREVIEW_PORT: "18790", AI_OFFICE_ACCOUNT_PREVIEW_ENABLED: "true" }).stdout);
  assert.equal(both.services.account.environment.AI_OFFICE_ACCOUNT_PREVIEW_ENABLED, "true");
  assert.equal(both.services["account-preview"].environment.AI_OFFICE_ACCOUNT_PREVIEW_ENABLED, "true");
});
