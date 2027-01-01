// G3 transport and resolver, offline. Real TLS runs over in-memory stream pairs (no port, no network): the
// server side is a TLSSocket with a throwaway test certificate, the client side is tls.connect on the other
// end with a throwaway test CA added by the test's own connect wrapper. The CA and leaf certificates are made
// with openssl in a temporary directory at the start and deleted at the end; they are never committed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import test, { after, before } from "node:test";
import tls from "node:tls";
import { createCallbackVerifier, createDestinationGuard, postSigned, signWebhook } from "../src/office-mcp-events-delivery.mjs";
import { createMemoryEventsBackend } from "../src/office-mcp-events-store.mjs";
import { CASES as G2_CASES } from "./contracts/mcp-events-delivery-cases.mjs";
import { createPinnedHttpsTransport, createPublicResolver, normalizeAddress, RESOLVER_LIMIT_BOUNDS,
  TRANSPORT_LIMIT_BOUNDS } from "../src/office-mcp-events-transport.mjs";

const NAME = "receiver.example.net";
const PINNED = "203.0.114.10";
// Fixture values, not approved limits.
const LIMITS = Object.freeze({ connectTimeoutMs: 300, timeoutMs: 1500, maxRequestBytes: 262144, maxResponseBytes: 4096,
  maxHeaderBytes: 2048, maxHeaderCount: 16, maxInFlight: 2 });
const HEADERS = Object.freeze({ "content-type": "application/json", "webhook-id": "evt_g3AAAAAAAAAAAAAAAAAAAA",
  "webhook-timestamp": "1800000000", "webhook-signature": "v1,AAAA", "x-mcp-subscription-id": "sub_g3" });
const sleep = (ms, signal) => new Promise(resolve => {
  if (signal?.aborted) return resolve();
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});
const turn = () => new Promise(resolve => setImmediate(resolve));

let dir;
const pki = {};
before(() => {
  dir = mkdtempSync(join(tmpdir(), "g3pkiA1"));
  const run = args => execFileSync("openssl", args, { cwd: dir, stdio: ["ignore", "ignore", "pipe"] });
  const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes"];
  run(["req", "-x509", ...ec, "-keyout", "ca.key", "-out", "ca.crt", "-subj", "/CN=G3 throwaway test CA", "-days", "2",
    "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign"]);
  writeFileSync(join(dir, "ca.cnf"), "[ca]\ndefault_ca=d\n[d]\ndatabase=index.txt\nnew_certs_dir=.\nserial=serial\ndefault_md=sha256\n" +
    "policy=p\nunique_subject=no\ncopy_extensions=copy\n[p]\ncommonName=supplied\n");
  writeFileSync(join(dir, "index.txt"), "");
  writeFileSync(join(dir, "serial"), "1000\n");
  const leaf = (name, sans, dates) => {
    run(["req", ...ec, "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=${sans[0]}`,
      "-addext", "subjectAltName=" + sans.map(s => "DNS:" + s).join(","), "-addext", "extendedKeyUsage=serverAuth"]);
    run(["ca", "-batch", "-config", "ca.cnf", "-cert", "ca.crt", "-keyfile", "ca.key", "-in", `${name}.csr`, "-out", `${name}.crt`,
      ...(dates ?? ["-days", "2"])]);
    return { key: readFileSync(join(dir, `${name}.key`)), cert: readFileSync(join(dir, `${name}.crt`)) };
  };
  pki.ca = readFileSync(join(dir, "ca.crt"));
  pki.good = leaf("good", [NAME, "v6.example.net", "hooks.g3fixture.net"]);
  pki.wrong = leaf("wrong", ["other.example.net"]);
  pki.expired = leaf("expired", [NAME], ["-startdate", "20200101000000Z", "-enddate", "20200102000000Z"]);
  run(["req", "-x509", ...ec, "-keyout", "self.key", "-out", "self.crt", "-subj", `/CN=${NAME}`, "-days", "2",
    "-addext", `subjectAltName=DNS:${NAME}`]);
  pki.self = { key: readFileSync(join(dir, "self.key")), cert: readFileSync(join(dir, "self.crt")) };
});
after(() => rmSync(dir, { recursive: true, force: true }));

/**
 * The test's connect: records the options the transport passed, then runs real TLS over an in-memory pair.
 * `serve(server, request)` answers on the server socket once the full request has arrived.
 */
function memory({ leaf = "good", serve = defaultServe, remote, serverOptions = {}, noServer = false } = {}) {
  const seen = { options: [], requests: [], sockets: [] };
  const connect = options => {
    seen.options.push(options);
    const [a, b] = duplexPair();
    if (!noServer) {
      const server = new tls.TLSSocket(a, { isServer: true, ALPNProtocols: ["http/1.1"],
        secureContext: tls.createSecureContext({ ...pki[leaf], ...serverOptions }) });
      server.on("error", () => {});
      let raw = Buffer.alloc(0), answered = false;
      server.on("data", chunk => {
        raw = Buffer.concat([raw, chunk]);
        const end = raw.indexOf("\r\n\r\n");
        if (end === -1 || answered) return;
        const length = Number(/content-length: (\d+)/.exec(raw.subarray(0, end).toString())?.[1] ?? 0);
        if (raw.length < end + 4 + length) return;
        answered = true;
        const request = { raw, head: raw.subarray(0, end).toString("latin1"), body: raw.subarray(end + 4) };
        seen.requests.push(request);
        serve(server, request);
      });
    }
    const client = tls.connect({ ...options, socket: b, ca: pki.ca });
    Object.defineProperty(client, "remoteAddress", { value: remote ?? options.host, configurable: true });
    seen.sockets.push(client);
    return client;
  };
  return { connect, seen };
}
function defaultServe(server, request) {
  const parsed = JSON.parse(request.body.toString() || "{}");
  const body = Buffer.from(parsed.type === "verification" ? JSON.stringify({ challenge: parsed.challenge }) : "{}");
  server.end(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body}`);
}
const answer = text => (server) => server.end(text);
const transportFor = (connect, extra = {}) => createPinnedHttpsTransport({ connect, limits: LIMITS, sleep, env: {}, ...extra });
const request = (extra = {}) => ({ address: PINNED, family: 4, port: 443, servername: NAME, host: NAME, path: "/mcp-events/cbG3?x=1",
  headers: { ...HEADERS }, body: Buffer.from('{"eventId":"evt_g3","data":{"ok":true}}'), timeoutMs: 1500, maxResponseBytes: 4096, ...extra });
const reason = async promise => { try { await promise; return "resolved"; } catch (error) { return error.reason ?? "no-reason"; } };

test("construction: every limit explicit and bounded, no ca option, refused when TLS checks are off", () => {
  const { connect } = memory();
  assert.doesNotThrow(() => transportFor(connect));
  assert.throws(() => createPinnedHttpsTransport({ connect, limits: LIMITS, env: {} }), TypeError, "sleep is required");
  assert.throws(() => transportFor(connect, { ca: pki.ca }), TypeError, "no ca override");
  assert.throws(() => transportFor(connect, { rejectUnauthorized: false }), TypeError);
  assert.throws(() => transportFor(connect, { env: { NODE_TLS_REJECT_UNAUTHORIZED: "0" } }), TypeError);
  for (const bad of [{ ...LIMITS, maxInFlight: undefined }, { ...LIMITS, timeoutMs: 10001 }, { ...LIMITS, maxRequestBytes: 1000 },
    { ...LIMITS, maxResponseBytes: TRANSPORT_LIMIT_BOUNDS.maxResponseBytes + 1 }, { ...LIMITS, extra: 1 }]) {
    assert.throws(() => transportFor(connect, { limits: bad }), TypeError, JSON.stringify(bad));
  }
});

test("the right certificate passes; connect gets the pinned address, the host name for TLS, and no lookup", async () => {
  const { connect, seen } = memory({ serve: answer("HTTP/1.1 202 Accepted\r\ncontent-length: 7\r\n\r\n{\"a\":1}") });
  const transport = transportFor(connect);
  const result = await transport.post(request());
  assert.equal(result.status, 202);
  assert.equal(result.body.toString(), '{"a":1}');
  const [options] = seen.options;
  assert.equal(options.host, PINNED);
  assert.equal(options.port, 443);
  assert.equal(options.servername, NAME);
  assert.equal(options.rejectUnauthorized, true);
  assert.equal(options.checkServerIdentity, tls.checkServerIdentity);
  assert.equal(options.minVersion, "TLSv1.2");
  assert.deepEqual(options.ALPNProtocols, ["http/1.1"]);
  assert.equal(options.autoSelectFamily, false);
  assert.equal(options.agent, false);
  assert.ok(!("ca" in options), "the transport never passes a CA");
  assert.throws(() => options.lookup(NAME, {}, () => {}), error => error.reason === "blocked_address", "lookup refuses");
  const [wire] = seen.requests;
  assert.equal(wire.head, ["POST /mcp-events/cbG3?x=1 HTTP/1.1", `host: ${NAME}`, "content-type: application/json",
    `webhook-id: ${HEADERS["webhook-id"]}`, "webhook-timestamp: 1800000000", "webhook-signature: v1,AAAA", "x-mcp-subscription-id: sub_g3",
    `content-length: ${request().body.length}`, "user-agent: ai-office-mcp-events/1", "accept: application/json", "connection: close"].join("\r\n"));
  assert.ok(wire.body.equals(request().body), "exactly the signed bytes");
  assert.doesNotMatch(wire.head, /accept-encoding|transfer-encoding/);
  while (transport.stats().inFlight) await turn();
});

test("proxy variables in the process have no effect", async () => {
  const saved = { ...process.env };
  Object.assign(process.env, { HTTPS_PROXY: "http://proxy.invalid:3128", HTTP_PROXY: "http://proxy.invalid:3128", NO_PROXY: "",
    NODE_USE_ENV_PROXY: "1" });
  try {
    const { connect, seen } = memory();
    const transport = createPinnedHttpsTransport({ connect, limits: LIMITS, sleep });
    assert.equal((await transport.post(request())).status, 200);
    assert.equal(seen.options[0].host, PINNED);
  } finally {
    for (const name of ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY"]) {
      if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
    }
  }
});

test("a wrong name, an expired, a self-signed or an unauthorized certificate is tls", async () => {
  for (const leaf of ["wrong", "expired", "self"]) {
    const { connect, seen } = memory({ leaf });
    assert.equal(await reason(transportFor(connect).post(request())), "tls", leaf);
    assert.equal(seen.requests.length, 0, `${leaf}: nothing was sent`);
  }
  const { connect } = memory({ serverOptions: { maxVersion: "TLSv1.1", minVersion: "TLSv1" } });
  assert.notEqual(await reason(transportFor(connect).post(request())), "resolved", "TLS below 1.2 never completes");
  // A socket that reports a handshake without authorization.
  const fake = () => { const s = new EventEmitter(); Object.assign(s, { authorized: false, remoteAddress: PINNED, destroyed: false,
    getProtocol: () => "TLSv1.3", alpnProtocol: "http/1.1", write() {}, destroy() { this.destroyed = true; setImmediate(() => this.emit("close")); } });
    setImmediate(() => s.emit("secureConnect")); return s; };
  assert.equal(await reason(transportFor(fake).post(request())), "tls");
});

test("a socket connected to any other address than the pinned one is blocked_address", async () => {
  for (const remote of ["203.0.114.11", "10.0.0.7", "::ffff:203.0.114.10", undefined]) {
    const { connect, seen } = memory({ remote: remote ?? "" });
    assert.equal(await reason(transportFor(connect).post(request())), "blocked_address", String(remote));
    assert.equal(seen.requests.length, 0);
  }
  const { connect } = memory({ remote: "2001:4860:0:0:0:0:0:1" });
  assert.equal((await transportFor(connect).post(request({ address: "2001:4860::1", family: 6, servername: "v6.example.net",
    host: "v6.example.net" }))).status, 200, "the same IPv6 address in another spelling");
});

test("the request is refused before any connection when the target or the headers are not exactly G2's", async () => {
  const { connect, seen } = memory();
  const transport = transportFor(connect);
  for (const [extra, expected] of [[{ address: "10.0.0.7" }, "blocked_address"], [{ address: "::ffff:8.8.8.8", family: 6 }, "blocked_address"],
    [{ family: 6 }, "blocked_address"], [{ port: 8443 }, "blocked_address"], [{ servername: "8.8.8.8", host: "8.8.8.8" }, "blocked_address"],
    [{ host: "other.example.net" }, "blocked_address"], [{ servername: "localhost", host: "localhost" }, "blocked_address"],
    [{ headers: { ...HEADERS, "webhook-id": "a\r\nx-evil: 1" } }, "unreachable"], [{ headers: { ...HEADERS, extra: "1" } }, "unreachable"],
    [{ headers: { ...HEADERS, "webhook-signature": "v".repeat(1025) } }, "unreachable"], [{ headers: (({ "webhook-id": _, ...rest }) => rest)(HEADERS) }, "unreachable"],
    [{ path: "/a b" }, "unreachable"], [{ path: "relative" }, "unreachable"], [{ path: "/" + "a".repeat(2048) }, "unreachable"],
    [{ body: "not a buffer" }, "unreachable"], [{ body: Buffer.alloc(262145) }, "unreachable"]]) {
    assert.equal(await reason(transport.post(request(extra))), expected, JSON.stringify(extra).slice(0, 80));
  }
  assert.equal(seen.options.length, 0, "connect was never called");
});

test("a redirect is returned as a status and never followed", async () => {
  const { connect, seen } = memory({ serve: answer("HTTP/1.1 302 Found\r\nlocation: https://10.0.0.7/steal\r\ncontent-length: 0\r\n\r\n") });
  const result = await transportFor(connect).post(request());
  assert.equal(result.status, 302);
  assert.equal(seen.options.length, 1, "one connection only");
});

test("response bounds: headers, header count, and bodies by length, chunked and close", async () => {
  const cases = [
    ["HTTP/1.1 200 OK\r\nx-pad: " + "a".repeat(LIMITS.maxHeaderBytes) + "\r\n\r\n", "response_too_large"],
    ["HTTP/1.1 200 OK\r\n" + Array.from({ length: LIMITS.maxHeaderCount + 1 }, (_, i) => `x-h${i}: 1`).join("\r\n") + "\r\n\r\n", "response_too_large"],
  ];
  for (const [text, expected] of cases) {
    const { connect } = memory({ serve: answer(text) });
    assert.equal(await reason(transportFor(connect).post(request())), expected);
  }
  const big = "b".repeat(LIMITS.maxResponseBytes + 10);
  for (const text of [`HTTP/1.1 200 OK\r\ncontent-length: ${big.length}\r\n\r\n${big}`,
    `HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n${(big.length).toString(16)}\r\n${big}\r\n0\r\n\r\n`,
    `HTTP/1.1 200 OK\r\n\r\n${big}`]) {
    const { connect } = memory({ serve: answer(text) });
    const result = await transportFor(connect).post(request({ maxResponseBytes: 1000 }));
    assert.equal(result.body.length, 1001, "read stops at the cap plus one byte, which G2 turns into response_too_large");
  }
  // The reader stops at the cap even while the peer keeps the connection open and keeps sending.
  for (const text of [`HTTP/1.1 200 OK\r\n\r\n${big}`, `HTTP/1.1 200 OK\r\ncontent-length: 100000\r\n\r\n${big}`]) {
    const open = memory({ serve: server => server.write(text) });
    const result = await transportFor(open.connect).post(request({ maxResponseBytes: 1000, timeoutMs: 1000 }));
    assert.equal(result.body.length, 1001);
  }
  const { connect } = memory({ serve: answer("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\nx-trailer: 1\r\n\r\n") });
  assert.equal((await transportFor(connect).post(request())).body.toString(), "hello world");
});

test("a chunked body that never ends, a stalled handshake and a stalled body end in timeout", async () => {
  {
    const { connect } = memory({ serve: server => server.write("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n5\r\nhello\r\n") });
    assert.equal(await reason(transportFor(connect).post(request({ timeoutMs: 200 }))), "timeout");
  }
  {
    const { connect } = memory({ noServer: true });
    const started = Date.now();
    assert.equal(await reason(transportFor(connect).post(request())), "timeout");
    assert.ok(Date.now() - started < LIMITS.timeoutMs, "the connect bound, not the total bound");
  }
  {
    const { connect } = memory({ serve: server => server.write("HTTP/1.1 200 OK\r\ncontent-length: 10\r\n\r\nabc") });
    assert.equal(await reason(transportFor(connect).post(request({ timeoutMs: 200 }))), "timeout");
  }
});

test("an aborted signal ends the exchange and closes the socket", async () => {
  const { connect, seen } = memory({ serve: () => {} });
  const transport = transportFor(connect);
  const controller = new AbortController();
  const pending = transport.post(request({ signal: controller.signal }));
  while (seen.requests.length === 0) await turn();
  const started = Date.now();
  controller.abort();
  assert.equal(await reason(pending), "timeout");
  assert.ok(Date.now() - started < 500, "at once, not at the time limit");
  while (!seen.sockets[0].destroyed) await turn();
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(await reason(transport.post(request({ signal: aborted.signal }))), "timeout");
});

test("malformed or unsupported responses are unreachable", async () => {
  for (const text of ["HTTP/1.1 200 OK\r\ncontent-encoding: gzip\r\ncontent-length: 2\r\n\r\n{}", "HTTP/2 200\r\n\r\n", "garbage\r\n\r\n",
    "HTTP/1.1 200 OK\r\ncontent-length: 2\r\ntransfer-encoding: chunked\r\n\r\n{}", "HTTP/1.1 200 OK\r\ncontent-length: 2\r\ncontent-length: 3\r\n\r\n{}",
    "HTTP/1.1 101 Switching Protocols\r\n\r\n", "HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n",
    "HTTP/1.1 200 OK\r\ncontent-length: 10\r\n\r\nabc"]) {
    const { connect } = memory({ serve: answer(text) });
    assert.equal(await reason(transportFor(connect).post(request())), "unreachable", JSON.stringify(text).slice(0, 60));
  }
  const { connect } = memory({ serve: answer("HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 204 No Content\r\ncontent-length: 0\r\n\r\n") });
  assert.equal((await transportFor(connect).post(request())).status, 204, "one 100 Continue is skipped");
  const lost = memory({ serve: server => server.end() }); // closed with no response
  assert.equal(await reason(transportFor(lost.connect).post(request())), "unreachable");
});

test("in-flight connections are counted until the socket closes, even if the peer ignores the close", async () => {
  const sockets = [];
  const fake = () => {
    const s = new EventEmitter();
    Object.assign(s, { authorized: true, remoteAddress: PINNED, destroyed: false, getProtocol: () => "TLSv1.3", alpnProtocol: "http/1.1",
      write() {}, destroy() { this.destroyed = true; } }); // "close" only when the test says
    sockets.push(s);
    setImmediate(() => s.emit("secureConnect"));
    return s;
  };
  const transport = transportFor(fake);
  const controllers = [new AbortController(), new AbortController()];
  const pending = controllers.map(c => transport.post(request({ signal: c.signal })));
  while (sockets.length < 2) await turn();
  assert.equal(await reason(transport.post(request())), "unreachable", "a third is refused at once");
  controllers.forEach(c => c.abort());
  assert.deepEqual(await Promise.all(pending.map(reason)), ["timeout", "timeout"]);
  assert.equal(transport.stats().inFlight, 2, "still counted: the sockets have not closed");
  assert.equal(await reason(transport.post(request())), "unreachable");
  sockets.forEach(s => s.emit("close"));
  assert.equal(transport.stats().inFlight, 0);
});

const table = entries => {
  const calls = [];
  const lookup = async (host, options) => { calls.push([host, options]); if (!(host in entries)) throw new Error("ENOTFOUND"); return entries[host]; };
  return { lookup, calls };
};
const RESOLVER_LIMITS = Object.freeze({ timeoutMs: 100, maxAnswers: 4 });

test("resolver: every answer, normalized, resolved again each time, with G1's host syntax", async () => {
  const { lookup, calls } = table({ [NAME]: [{ address: PINNED, family: 4 }, { address: "2001:4860:0:0::1", family: 6 }] });
  const resolve = createPublicResolver({ lookup, limits: RESOLVER_LIMITS, sleep });
  assert.deepEqual(await resolve(NAME), [{ address: PINNED, family: 4 }, { address: "2001:4860::1", family: 6 }]);
  await resolve(NAME);
  assert.equal(calls.length, 2, "no cache");
  assert.deepEqual(calls[0][1], { all: true, order: "verbatim" });
  for (const host of [NAME + ".", "Receiver.example.net", "8.8.8.8", "[2001:4860::1]", "printer.local", "localhost", "a..b.net", "", "x_y.example.net"]) {
    assert.equal(await reason(resolve(host)), "blocked_address", host);
  }
  assert.equal(calls.length, 2, "refused names are never looked up");
  assert.throws(() => createPublicResolver({ lookup, limits: { timeoutMs: 2001, maxAnswers: 4 }, sleep }), TypeError);
  assert.throws(() => createPublicResolver({ lookup, limits: { ...RESOLVER_LIMITS, maxAnswers: RESOLVER_LIMIT_BOUNDS.maxAnswers + 1 }, sleep }), TypeError);
});

test("resolver failures: empty, too many, malformed, error and timeout", async () => {
  const many = Array.from({ length: 5 }, (_, i) => ({ address: `8.8.8.${i + 1}`, family: 4 }));
  const { lookup } = table({ "empty.example.net": [], "many.example.net": many, "bad.example.net": [{ address: "not-an-ip", family: 4 }],
    "family.example.net": [{ address: "8.8.8.8", family: 6 }] });
  const resolve = createPublicResolver({ lookup, limits: RESOLVER_LIMITS, sleep });
  for (const host of ["empty.example.net", "many.example.net", "bad.example.net", "family.example.net", "missing.example.net"]) {
    assert.equal(await reason(resolve(host)), "unreachable", host);
  }
  const stuck = createPublicResolver({ lookup: () => new Promise(() => {}), limits: RESOLVER_LIMITS, sleep });
  assert.equal(await reason(stuck(NAME)), "timeout");
  const controller = new AbortController();
  const pending = stuck(NAME, { signal: controller.signal });
  controller.abort();
  assert.equal(await reason(pending), "timeout");
});

test("with G2's guard: mixed, mapped, NAT64, 6to4, Teredo and documentation answers are all refused", async () => {
  const { lookup } = table({
    [NAME]: [{ address: PINNED, family: 4 }],
    "mixed.example.net": [{ address: "8.8.4.4", family: 4 }, { address: "10.0.0.7", family: 4 }],
    "mapped.example.net": [{ address: "::ffff:10.0.0.1", family: 6 }],
    "mappedpublic.example.net": [{ address: "::ffff:8.8.8.8", family: 6 }],
    "nat64.example.net": [{ address: "64:ff9b::a00:1", family: 6 }],
    "nat64local.example.net": [{ address: "64:ff9b:1::a00:1", family: 6 }],
    "sixtofour.example.net": [{ address: "2002:a00:1::1", family: 6 }],
    "teredo.example.net": [{ address: "2001:0:4136:e378::1", family: 6 }],
    "docv6.example.net": [{ address: "2001:db8::1", family: 6 }],
    "docv4.example.net": [{ address: "198.51.100.7", family: 4 }],
    "metadata.example.net": [{ address: "169.254.169.254", family: 4 }],
    "ula.example.net": [{ address: "fd00::1", family: 6 }],
  });
  const guard = createDestinationGuard({ resolve: createPublicResolver({ lookup, limits: RESOLVER_LIMITS, sleep }) });
  const ok = await guard.check(`https://${NAME}/cb`);
  assert.equal(ok.ok, true);
  assert.equal(ok.address, PINNED);
  for (const host of ["mixed", "mapped", "mappedpublic", "nat64", "nat64local", "sixtofour", "teredo", "docv6", "docv4", "metadata", "ula"]) {
    assert.deepEqual(await guard.check(`https://${host}.example.net/cb`), { ok: false, reason: "blocked_address" }, host);
  }
  assert.deepEqual(await guard.check("https://missing.example.net/cb"), { ok: false, reason: "unreachable" });
});

test("end to end with G2: verification over real TLS, and G2's mapping of redirects, size, TLS and refused sockets", async () => {
  const { lookup } = table({ [NAME]: [{ address: PINNED, family: 4 }] });
  const guard = createDestinationGuard({ resolve: createPublicResolver({ lookup, limits: RESOLVER_LIMITS, sleep }) });
  const g2Limits = { timeoutMs: 1500, maxResponseBytes: 1000 };
  const verifier = (connect) => createCallbackVerifier({ transport: transportFor(connect), guard, limits: g2Limits, now: () => 1_800_000_000_000, sleep });
  const secret = "whsec_" + Buffer.alloc(32, 9).toString("base64");
  {
    const { connect, seen } = memory();
    assert.deepEqual(await verifier(connect).verify({ subscriptionId: "sub_g3", url: `https://${NAME}/cb`, secret }), { ok: true });
    const head = seen.requests[0].head, body = seen.requests[0].body;
    const id = /webhook-id: (\S+)/.exec(head)[1], timestamp = Number(/webhook-timestamp: (\d+)/.exec(head)[1]);
    assert.equal(/webhook-signature: (\S+)/.exec(head)[1], signWebhook({ keys: [Buffer.alloc(32, 9)], id, timestamp, body }),
      "the signature covers exactly the bytes on the wire");
  }
  const post = (connect, url = `https://${NAME}/cb`) => postSigned({ transport: transportFor(connect), guard, url, headers: { ...HEADERS },
    body: Buffer.from("{}"), limits: g2Limits, sleep });
  assert.deepEqual(await post(memory({ serve: answer("HTTP/1.1 301 Moved\r\nlocation: https://x/\r\ncontent-length: 0\r\n\r\n") }).connect),
    { reason: "redirect", status: 301 });
  assert.deepEqual(await post(memory({ serve: answer(`HTTP/1.1 200 OK\r\ncontent-length: 2000\r\n\r\n${"z".repeat(2000)}`) }).connect),
    { reason: "response_too_large" });
  assert.deepEqual(await post(memory({ leaf: "wrong" }).connect), { reason: "tls" });
  assert.deepEqual(await post(memory({ serve: answer("HTTP/1.1 204 No Content\r\ncontent-length: 0\r\n\r\n") }).connect),
    { status: 204, body: Buffer.alloc(0) });
  // A socket that ends up at another address: G2's postSigned keeps the transport's reason.
  assert.deepEqual(await post(memory({ remote: "10.0.0.7" }).connect), { reason: "blocked_address" });
  assert.deepEqual(await post(memory({ serve: answer("HTTP/1.1 200 OK\r\nx-pad: " + "a".repeat(LIMITS.maxHeaderBytes) + "\r\n\r\n") }).connect),
    { reason: "response_too_large" });
});

test("normalizeAddress", () => {
  assert.equal(normalizeAddress("2001:4860:0:0:0:0:0:1"), "2001:4860::1");
  assert.equal(normalizeAddress("2001:DB8::1"), "2001:db8::1");
  assert.equal(normalizeAddress("8.8.8.8"), "8.8.8.8");
  assert.equal(normalizeAddress("08.8.8.8"), null);
  assert.equal(normalizeAddress("example.net"), null);
  assert.equal(normalizeAddress(undefined), null);
});

/**
 * G3's transport with the mock's test surface ({ post, sent, script }) for G2's delivery cases: every post goes
 * over real TLS on an in-memory pair, and the server answers the way the mock's script step says
 * ("echo", a status code, "hang", "lost", or a function of the request returning { status, body }).
 */
function g3Transport() {
  const sent = [], script = [];
  return {
    sent, script,
    post(request) {
      const entry = { ...request, body: Buffer.from(request.body) };
      sent.push(entry);
      const step = script.shift() ?? "echo";
      const serve = async (server, wire) => {
        if (step === "hang") return;
        if (step === "lost") return server.end();
        let response;
        if (step === "echo") {
          const parsed = JSON.parse(wire.body.toString());
          response = { status: 200, body: Buffer.from(parsed.type === "verification" ? JSON.stringify({ challenge: parsed.challenge }) : "{}") };
        } else if (typeof step === "function") response = await step(entry);
        else response = { status: step, body: Buffer.from("{}") };
        if (server.destroyed) return;
        server.end(Buffer.concat([Buffer.from(`HTTP/1.1 ${response.status} X\r\ncontent-length: ${response.body.length}\r\n\r\n`), response.body]));
      };
      return transportFor(memory({ serve }).connect, { limits: { ...LIMITS, timeoutMs: 10000, connectTimeoutMs: 5000, maxInFlight: 16 } })
        .post(request);
    },
  };
}
for (const [name, run] of G2_CASES) {
  test("G2 delivery case over G3's transport: " + name, () => run({ backend: createMemoryEventsBackend, transport: g3Transport }));
}
