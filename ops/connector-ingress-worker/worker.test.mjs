// N7-EXT-C2: offline tests for the ingress Worker. Node 22's own Request/Response/Headers stand in for the Workers
// runtime and a function stands in for the Workers VPC Service binding (env.EDGE). No wrangler, no Cloudflare package,
// no network, no account; the end-to-end case runs the real connector edge and MCP gateway in process with a fake seat
// gate and fictional bearers and host.
import assert from "node:assert/strict";
import test from "node:test";
import { createConnectorEdge, createMemoryPairingStore, EDGE_PATHS } from "../../cloudflare-room/src/office-connector-edge.mjs";
import { createOfficeMcpGateway, GATEWAY_PROTOCOL_VERSIONS } from "../../cloudflare-room/src/office-mcp-gateway.mjs";
import worker, { handleIngress, INGRESS_LIMITS, INGRESS_PATHS, ingressRoutes, ingressSettings } from "./worker.mjs";

const HOST = "office-test.example.invalid";
const ORIGIN = `https://${HOST}`;
const BEARER = "aot_" + "g".repeat(43);

/** A fake VPC binding: records each request it gets and answers with `answer(request)`. */
function fakeEdge(answer = () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } })) {
  const calls = [];
  return { calls, fetch: async request => {
    const body = request.body ? new Uint8Array(await request.arrayBuffer()) : null;
    calls.push({ url: request.url, method: request.method, headers: Object.fromEntries(request.headers), body, redirect: request.redirect });
    return answer(request);
  } };
}
const env = (edge, extra = {}) => ({ INGRESS_ENABLED: "true", INGRESS_PUBLIC_HOST: HOST, INGRESS_OAUTH: "true", EDGE: edge, ...extra });
const post = (path, body, headers = {}) => {
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  return new Request(ORIGIN + path, { method: "POST", body: bytes, headers: { "content-length": String(bytes.byteLength),
    "content-type": "application/json", ...headers } });
};
const json = async response => JSON.parse(await response.text());
const INIT = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: GATEWAY_PROTOCOL_VERSIONS.at(-1), capabilities: {}, clientInfo: { name: "fixture", version: "1" } } });

test("the route table is the edge's: same paths, POST/DELETE on /mcp, OAuth paths only when asked for", () => {
  assert.deepEqual(INGRESS_PATHS, { ...EDGE_PATHS });
  assert.deepEqual(ingressRoutes(false), { "/mcp": ["POST", "DELETE"] });
  assert.deepEqual(ingressRoutes(true), { "/mcp": ["POST", "DELETE"], [EDGE_PATHS.resourceMetadata]: ["GET"],
    [EDGE_PATHS.serverMetadata]: ["GET"], [EDGE_PATHS.authorize]: ["GET", "POST"], [EDGE_PATHS.token]: ["POST"] });
  assert.deepEqual(INGRESS_LIMITS, { maxBodyBytes: 16384, maxResponseBytes: 262144, deadlineMs: 15000, maxHeaderValueLength: 4096 });
});

test("default off: anything but exactly right settings answers 503 with no subrequest", async () => {
  const edge = fakeEdge();
  const bad = [{}, { ...env(edge), INGRESS_ENABLED: "TRUE" }, { ...env(edge), INGRESS_ENABLED: "1" }, { ...env(edge), INGRESS_ENABLED: undefined },
    { ...env(edge), INGRESS_PUBLIC_HOST: "Office-Test.example.invalid" }, { ...env(edge), INGRESS_PUBLIC_HOST: "office-test.example.invalid:443" },
    { ...env(edge), INGRESS_PUBLIC_HOST: "localhost" }, { ...env(edge), INGRESS_OAUTH: "false" }, { ...env(edge), EDGE: undefined },
    { ...env(edge), EDGE: { fetch: "no" } }];
  for (const settings of bad) {
    assert.equal(ingressSettings(settings), null);
    const response = await handleIngress(post("/mcp", INIT), settings);
    assert.equal(response.status, 503);
    assert.deepEqual(await json(response), { error: "unavailable" });
  }
  assert.equal((await worker.fetch(post("/mcp", INIT), undefined)).status, 503);
  assert.equal(edge.calls.length, 0);
});

test("one exact call: fixed URL and Host, six headers only, manual redirects, the body as sent", async () => {
  const edge = fakeEdge();
  const response = await handleIngress(post("/mcp", INIT, { authorization: `Bearer ${BEARER}`, accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-06-18", "x-forwarded-proto": "http", "x-forwarded-for": "203.0.113.9", forwarded: "for=1.2.3.4",
    "cf-connecting-ip": "203.0.113.9", cookie: "a=b", "x-real-ip": "1", "user-agent": "fixture", via: "1.1 x" }), env(edge));
  assert.equal(response.status, 200);
  assert.deepEqual(await json(response), { ok: true });
  assert.equal(edge.calls.length, 1);
  const [call] = edge.calls;
  assert.equal(call.url, ORIGIN + "/mcp");
  assert.equal(call.method, "POST");
  assert.equal(call.redirect, "manual");
  assert.deepEqual(Object.keys(call.headers).sort(), ["accept", "authorization", "content-length", "content-type", "mcp-protocol-version"]);
  assert.equal(call.headers.authorization, `Bearer ${BEARER}`, "passed on unchanged");
  assert.equal(new TextDecoder().decode(call.body), INIT);
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("refusals before any subrequest: path, method, Host, scheme, query, encoding, headers and body", async () => {
  const edge = fakeEdge();
  const cases = [
    [new Request(ORIGIN + "/mcp/", { method: "DELETE" }), 404],
    [new Request(ORIGIN + "/MCP", { method: "DELETE" }), 404],
    [new Request(ORIGIN + "/%6Dcp", { method: "DELETE" }), 404],
    [new Request(ORIGIN + "/register", { method: "POST", body: "{}", headers: { "content-length": "2" } }), 404],
    [new Request(ORIGIN + "/internal/seat-gate/v1", { method: "POST", body: "{}", headers: { "content-length": "2" } }), 404],
    [new Request(ORIGIN + "/mcp", { method: "GET" }), 405],
    [new Request(ORIGIN + "/mcp", { method: "PUT", body: "{}" }), 405],
    [new Request(ORIGIN + "/token", { method: "GET" }), 405],
    [new Request(ORIGIN + "/mcp?x=1", { method: "DELETE" }), 404],
    [new Request(ORIGIN + "/mcp?", { method: "DELETE" }), 404],
    [new Request(ORIGIN + EDGE_PATHS.serverMetadata + "?a=1"), 404],
    [new Request("https://other.example.invalid/mcp", { method: "DELETE" }), 421],
    [new Request(ORIGIN + "/mcp", { method: "DELETE", headers: { host: "other.example.invalid" } }), 421],
    [new Request(`http://${HOST}/mcp`, { method: "DELETE" }), 400],
    [post("/mcp", INIT, { authorization: `Bearer ${BEARER}, Bearer ${BEARER}` }), 400],
    [post("/mcp", INIT, { "mcp-session-id": "a, b" }), 400],
    [post("/mcp", INIT, { accept: "x".repeat(INGRESS_LIMITS.maxHeaderValueLength + 1) }), 400],
    [new Request(ORIGIN + "/mcp", { method: "POST", body: INIT }), 411],
    [post("/mcp", "x".repeat(INGRESS_LIMITS.maxBodyBytes + 1)), 413],
    [post("/mcp", "{}", { "content-length": "3" }), 400],
    [post("/mcp", "{}", { "content-length": "-1" }), 411],
    [new Request(ORIGIN + "/mcp", { method: "DELETE", body: "{}", headers: { "content-length": "2" } }), 400],
  ];
  for (const [request, status] of cases) {
    const response = await handleIngress(request, env(edge));
    assert.equal(response.status, status, `${request.method} ${request.url}`);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(Object.keys(await json(response)).join(), "error", "a fixed body");
  }
  assert.equal(edge.calls.length, 0);
  const withoutOauth = await handleIngress(new Request(ORIGIN + EDGE_PATHS.serverMetadata), env(edge, { INGRESS_OAUTH: undefined }));
  assert.equal(withoutOauth.status, 404, "OAuth paths only with INGRESS_OAUTH");
  assert.equal((await handleIngress(new Request(ORIGIN + "/mcp", { method: "PUT", body: "{}" }), env(edge))).headers.get("allow"), "POST, DELETE");
  assert.equal(edge.calls.length, 0);
});

test("a body declared within the limit but longer when read is refused without a subrequest", async () => {
  const edge = fakeEdge();
  const big = new ReadableStream({ start(controller) { for (let i = 0; i < 5; i++) controller.enqueue(new Uint8Array(4096)); controller.close(); } });
  const response = await handleIngress(new Request(ORIGIN + "/mcp", { method: "POST", body: big, duplex: "half",
    headers: { "content-length": "100" } }), env(edge));
  assert.equal(response.status, 413);
  assert.equal(edge.calls.length, 0);
});

test("a query passes only on GET /authorize, unchanged", async () => {
  const edge = fakeEdge(() => new Response("<form></form>", { status: 200, headers: { "content-type": "text/html",
    "content-security-policy": "default-src 'none'", "x-frame-options": "DENY" } }));
  const response = await handleIngress(new Request(ORIGIN + "/authorize?response_type=code&state=s1"), env(edge));
  assert.equal(response.status, 200);
  assert.equal(edge.calls[0].url, ORIGIN + "/authorize?response_type=code&state=s1");
  assert.equal(response.headers.get("content-security-policy"), "default-src 'none'");
  assert.equal(response.headers.get("x-frame-options"), "DENY");
});

test("responses: status and body unchanged, header allowlist, redirects only from /authorize and never followed", async () => {
  const leaky = fakeEdge(() => new Response("{\"error\":\"x\"}", { status: 401, headers: { "content-type": "application/json",
    "www-authenticate": `Bearer resource_metadata="${ORIGIN}${EDGE_PATHS.resourceMetadata}"`, "set-cookie": "s=1", server: "edge",
    "x-powered-by": "node", location: "https://elsewhere.example.invalid/", "mcp-session-id": "sess-1" } }));
  const response = await handleIngress(post("/mcp", INIT), env(leaky));
  assert.equal(response.status, 401);
  assert.equal(await response.text(), "{\"error\":\"x\"}");
  assert.deepEqual([...response.headers.keys()].sort(), ["cache-control", "content-type", "mcp-session-id", "www-authenticate",
    "x-content-type-options"]);
  const redirect = fakeEdge(() => new Response(null, { status: 302, headers: { location: "https://claude.ai/api/mcp/auth_callback?code=c&state=s" } }));
  const authorized = await handleIngress(post("/authorize", "request=r&pairing_code=p", { "content-type": "application/x-www-form-urlencoded" }), env(redirect));
  assert.equal(authorized.status, 302);
  assert.equal(authorized.headers.get("location"), "https://claude.ai/api/mcp/auth_callback?code=c&state=s", "passed, not followed");
  assert.equal(redirect.calls.length, 1);
  const elsewhere = fakeEdge(() => new Response(null, { status: 307, headers: { location: "https://elsewhere.example.invalid/mcp" } }));
  const refused = await handleIngress(post("/mcp", INIT), env(elsewhere));
  assert.equal(refused.status, 502);
  assert.deepEqual(await json(refused), { error: "outcome_unknown" });
  assert.equal(elsewhere.calls.length, 1, "no second request");
  const metadata = await handleIngress(new Request(ORIGIN + EDGE_PATHS.serverMetadata), env(elsewhere));
  assert.deepEqual([metadata.status, await json(metadata)], [502, { error: "upstream_unavailable" }]);
});

test("lost answers: a throw, a timeout or an over-long body is a fixed 502; outcome unknown for writes; never retried", async () => {
  const writes = [post("/mcp", INIT), new Request(ORIGIN + "/mcp", { method: "DELETE" }),
    post("/token", "grant_type=x", { "content-type": "application/x-www-form-urlencoded" }),
    post("/authorize", "request=r", { "content-type": "application/x-www-form-urlencoded" })];
  const reads = [new Request(ORIGIN + EDGE_PATHS.serverMetadata), new Request(ORIGIN + EDGE_PATHS.resourceMetadata),
    new Request(ORIGIN + "/authorize?state=s")];
  const upstreams = {
    throws: () => { throw new TypeError("Network connection lost: tunnel down, secret detail"); },
    // AbortSignal.timeout's timer does not keep Node's event loop alive; a referenced timer stands in for the client.
    hangs: request => new Promise((resolve, reject) => {
      const alive = setTimeout(() => {}, 5000);
      request.signal.addEventListener("abort", () => { clearTimeout(alive); reject(request.signal.reason); });
    }),
    long: () => new Response(new Uint8Array(INGRESS_LIMITS.maxResponseBytes + 1), { status: 200 }),
    brokenBody: () => new Response(new ReadableStream({ pull(controller) { controller.error(new Error("reset")); } }), { status: 200 }),
  };
  for (const [name, answer] of Object.entries(upstreams)) {
    for (const [requests, error] of [[writes, "outcome_unknown"], [reads, "upstream_unavailable"]]) {
      for (const template of requests) {
        const edge = fakeEdge(answer);
        const request = template.clone();
        const response = await handleIngress(request, env(edge), { deadlineMs: 20 });
        assert.equal(response.status, 502, `${name} ${template.method} ${template.url}`);
        const text = await response.text();
        assert.deepEqual(JSON.parse(text), { error });
        assert.doesNotMatch(text, /secret|tunnel|reset/);
        assert.equal(edge.calls.length, 1, "exactly one attempt");
      }
    }
  }
});

test("end to end offline: the real connector edge and gateway behind the fake binding", async () => {
  const NOW = Date.parse("2030-01-01T00:00:00Z");
  const gate = { inspect: async bearer => {
    if (bearer !== BEARER) throw Object.assign(new Error("denied"), { code: "E_UNAUTHENTICATED", status: 401 });
    return { seat: "grok", scopes: ["office.task:read", "office.task:write", "office.inbox:read", "office.inbox:ack"], expiresAt: NOW + 3600000 };
  } };
  for (const op of ["write", "readTask", "readEvent", "readInbox", "ackInbox"]) gate[op] = async () => ({ ok: true });
  const gateway = createOfficeMcpGateway({ enabled: true, killSwitch: () => false, gate, allowedHost: HOST, bearerPattern: /^aot_[A-Za-z0-9_-]{43}$/,
    limits: { maxBodyBytes: 4096, requestsPerMinute: 30, failedAuthPerMinute: 5, maxSessions: 4, maxSessionsPerCredential: 2,
      maxPendingPerCredential: 3, sessionIdleMs: 600000, sessionMaxMs: 3600000, callTimeoutMs: 1000 },
    now: () => NOW, sleep: () => new Promise(() => {}) });
  let n = 1;
  const edge = createConnectorEdge({ enabled: true, killSwitch: () => false, publicHost: HOST, gateway, now: () => NOW,
    sleep: () => new Promise(() => {}), random: size => Buffer.alloc(size, (n++) % 251 + 1), log: () => {},
    oauth: { enabled: true, clientId: "aioffice-duet-test", pairings: createMemoryPairingStore(null), inspect: gate.inspect,
      limits: { pendingTtlMs: 600000, codeTtlMs: 60000, maxPending: 4, maxAttempts: 3, requestsPerMinute: 60, maxFormBytes: 2048, callTimeoutMs: 2000 } } });
  // Stand-in for tunnel + session A's relay: HTTPS ended, x-forwarded-proto set locally, the request passed as the edge takes it.
  const binding = { fetch: async request => {
    const url = new URL(request.url);
    const headers = { ...Object.fromEntries(request.headers), host: url.host, "x-forwarded-proto": "https" };
    const body = request.body ? new Uint8Array(await request.arrayBuffer()) : undefined;
    const answer = await edge.handle({ method: request.method, path: url.pathname + url.search, headers, body });
    return new Response(answer.body ?? null, { status: answer.status, headers: answer.headers });
  } };
  const metadata = await handleIngress(new Request(ORIGIN + EDGE_PATHS.resourceMetadata), env(binding));
  assert.equal(metadata.status, 200);
  assert.equal((await json(metadata)).resource, ORIGIN + "/mcp");
  const server = await json(await handleIngress(new Request(ORIGIN + EDGE_PATHS.serverMetadata), env(binding)));
  assert.deepEqual([server.issuer, server.code_challenge_methods_supported], [ORIGIN, ["S256"]]);
  const anonymous = await handleIngress(post("/mcp", INIT, { accept: "application/json, text/event-stream" }), env(binding));
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.headers.get("www-authenticate"), /resource_metadata=/);
  const init = await handleIngress(post("/mcp", INIT, { accept: "application/json, text/event-stream", authorization: `Bearer ${BEARER}` }), env(binding));
  assert.equal(init.status, 200);
  assert.ok(init.headers.get("mcp-session-id"), "the session header comes back");
  assert.equal((await json(init)).result.serverInfo.name, "ai-office-test-task-gateway");
  const spoofed = await handleIngress(new Request(ORIGIN + "/mcp", { method: "DELETE", headers: { host: "evil.example.invalid" } }), env(binding));
  assert.equal(spoofed.status, 421);
});

test("the module imports nothing and has no deployment configuration beside it", async () => {
  const { readFile, readdir } = await import("node:fs/promises");
  const here = new URL(".", import.meta.url);
  const source = await readFile(new URL("worker.mjs", here), "utf8");
  assert.equal(/^\s*import\s/m.test(source), false);
  assert.equal(/console\./.test(source), false, "no logging");
  assert.deepEqual((await readdir(here)).sort(), ["worker.mjs", "worker.test.mjs"]);
});
