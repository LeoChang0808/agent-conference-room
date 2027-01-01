// Offline checks of the default-off host-only preview adapter. Every server and
// client here uses Unix sockets in a temporary directory: no TCP port is opened,
// nothing reaches the host's network, and no login exists.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { createServer, request } from "node:http";
import { createConnection } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RESERVED_PORTS, createPreviewHandler, createPreviewServer, previewListenAddress, previewPort, startAccountRelay, startPreview } from "./account-preview.mjs";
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
      "content-type": "application/json", "content-length": "2", "sec-fetch-site": "same-origin", "x-office-csrf": "c" } });
    assert.equal(post.status, 200);
    assert.equal(w.account.seen[1].headers.origin, `http://127.0.0.1:${ACCOUNT}`);
    assert.equal(w.account.seen[1].body, "{}");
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

test("the compose override is not applied by default, binds the host loopback only, and keeps Account private", () => {
  const base = JSON.parse(readFileSync(join(here, "compose.json"), "utf8"));
  assert.equal(base.services["account-preview"], undefined, "the base compose has no preview service");
  assert.equal(JSON.stringify(base).includes("AI_OFFICE_ACCOUNT_PREVIEW"), false);
  const override = JSON.parse(readFileSync(join(here, "compose.account-preview.json"), "utf8"));
  const preview = override.services["account-preview"];
  assert.deepEqual(preview.profiles, ["account-preview"]);
  assert.deepEqual(preview.ports, ["127.0.0.1:${AI_OFFICE_ACCOUNT_PREVIEW_PORT:?set an explicit preview port}:${AI_OFFICE_ACCOUNT_PREVIEW_PORT:?set an explicit preview port}"]);
  assert.equal(preview.environment.AI_OFFICE_ACCOUNT_PREVIEW_ENABLED, "${AI_OFFICE_ACCOUNT_PREVIEW_ENABLED:-false}");
  assert.deepEqual(preview.networks, ["preview"]);
  assert.deepEqual(preview.volumes, ["account-link:/account-link"]);
  for (const key of ["read_only", "init"]) assert.equal(preview[key], true, key);
  assert.equal(preview.user, "999:999");
  assert.deepEqual(preview.cap_drop, ["ALL"]);
  assert.equal(preview.restart, "no");
  // Account itself gains only the relay volume: no port, no new network.
  assert.deepEqual(override.services.account, { volumes: ["account-link:/account-link"] });
  assert.equal(override.networks.preview.internal, undefined, "a published port needs a non-internal network");
  assert.match(override.volumes["account-link"].driver_opts.o, /uid=999,gid=999,mode=0700/);
  assert.equal(override.volumes["account-link"].driver_opts.type, "tmpfs");
  for (const reserved of RESERVED_PORTS) assert.equal(JSON.stringify(override).includes(String(reserved)), false, String(reserved));
  assert.equal(JSON.stringify(override).includes("0.0.0.0"), false);
});
