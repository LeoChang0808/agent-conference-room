// N7-EXT-C2: offline tests for the ingress Worker. Node 22's own Request/Response/Headers stand in for the Workers
// runtime and a function stands in for the Workers VPC Service binding (env.EDGE). No wrangler, no Cloudflare package,
// no network, no account; the end-to-end case runs the real connector edge and MCP gateway in process with a fake seat
// gate and fictional bearers and host.
import assert from "node:assert/strict";
import test from "node:test";
import { createConnectorEdge, createMemoryPairingStore, EDGE_PATHS } from "../../cloudflare-room/src/office-connector-edge.mjs";
import { createOfficeMcpGateway, GATEWAY_PROTOCOL_VERSIONS } from "../../cloudflare-room/src/office-mcp-gateway.mjs";
import { CLAUDE_HOSTED_REDIRECT_URI, OPENAI_REDIRECT_DOMAINS } from "../../cloudflare-room/src/office-connector-edge.mjs";
import worker, { handleIngress, INGRESS_LIMITS, INGRESS_PATHS, INGRESS_REDIRECTS, ingressRoutes, ingressSettings } from "./worker.mjs";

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
  assert.deepEqual(INGRESS_LIMITS, { maxBodyBytes: 16384, maxResponseBytes: 262144, deadlineMs: 15000, maxHeaderValueLength: 4096,
    maxQueryLength: 2048, maxUrlLength: 4096 });
  assert.deepEqual(INGRESS_REDIRECTS, { claude: CLAUDE_HOSTED_REDIRECT_URI, openaiDomains: [...OPENAI_REDIRECT_DOMAINS] });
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

test("one exact non-browser call: fixed URL and Host, six base headers only, manual redirects, body as sent", async () => {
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
  const callback = `https://claude.ai/api/mcp/auth_callback?code=c&state=s&iss=${encodeURIComponent(ORIGIN)}`;
  const redirect = fakeEdge(() => new Response(null, { status: 302, headers: { location: callback } }));
  const authorized = await handleIngress(post("/authorize", "request=r&pairing_code=p", { "content-type": "application/x-www-form-urlencoded" }), env(redirect));
  assert.equal(authorized.status, 302);
  assert.equal(authorized.headers.get("location"), callback, "passed, not followed");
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
    post("/authorize", "request=r", { "content-type": "application/x-www-form-urlencoded" }),
    // GET /authorize stores a pending pairing challenge at the edge, so its lost answer is unknown too.
    new Request(ORIGIN + "/authorize?state=s")];
  const reads = [new Request(ORIGIN + EDGE_PATHS.serverMetadata), new Request(ORIGIN + EDGE_PATHS.resourceMetadata)];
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
  const logs = [];
  const NOW = Date.parse("2030-01-01T00:00:00Z");
  const gate = { inspect: async bearer => {
    if (bearer !== BEARER) throw Object.assign(new Error("denied"), { code: "E_UNAUTHENTICATED", status: 401 });
    return { seat: "grok", scopes: ["office.task:read", "office.task:write", "office.inbox:read", "office.inbox:ack"], expiresAt: NOW + 3600000 };
  } };
  for (const op of ["write", "readTask", "readEvent", "readInbox", "ackInbox"]) gate[op] = async () => ({ ok: true });
  const gateway = createOfficeMcpGateway({ enabled: true, log: entry => logs.push(entry), killSwitch: () => false, gate, allowedHost: HOST, bearerPattern: /^aot_[A-Za-z0-9_-]{43}$/,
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
  const send = (message, headers = {}) => worker.fetch(post("/mcp", message, {
    accept: "application/json, text/event-stream", authorization: `Bearer ${BEARER}`, ...headers
  }), env(binding));
  const call = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "office_meeting_read", arguments: {} } });
  const session = { "mcp-session-id": init.headers.get("mcp-session-id") };
  assert.equal((await send(INIT)).status, 200);
  for (const [headers, reason] of [[{}, "session_missing"], [session, "protocol_version"],
    [{ ...session, "mcp-protocol-version": "invalid" }, "protocol_version"]]) {
    assert.equal((await send(call, headers)).status, 400);
    assert.equal(logs.at(-1).reason, reason);
  }
  assert.equal((await send(INIT)).status, 429);
  assert.equal(logs.at(-1).reason, "session_limit");
  assert.equal((await send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    { ...session, "mcp-protocol-version": GATEWAY_PROTOCOL_VERSIONS.at(-1) })).status, 202);
  const spoofed = await handleIngress(new Request(ORIGIN + "/mcp", { method: "DELETE", headers: { host: "evil.example.invalid" } }), env(binding));
  assert.equal(spoofed.status, 421);
});

test("the module imports nothing and has no deployment configuration beside it", async () => {
  const { readFile, readdir } = await import("node:fs/promises");
  const here = new URL(".", import.meta.url);
  const source = await readFile(new URL("worker.mjs", here), "utf8");
  assert.equal(/^\s*import\s/m.test(source), false);
  assert.deepEqual(source.match(/console\..*/g), ['console.log({ layer: "worker", status: answer.status, reason }); } catch {}']);
  assert.deepEqual((await readdir(here)).sort(), ["worker.mjs", "worker.test.mjs"]);
});

// --- QA follow-up (Dot): finite whole deadline, single headers, hop-by-hop nominations, raw paths, bodies ---

/** A request object as a runtime could hand it over, without Node's own URL normalization. */
const raw = (url, method = "DELETE", headers = {}, body = null) => ({ url, method, headers: new Headers(headers), body });

test("one finite deadline: a binding that ignores its signal, or streams that ignore cancel, still end in time", async () => {
  const deadlineMs = 40;
  const never = () => new Promise(() => {});
  const stuckStream = () => new ReadableStream({ pull: () => never(), cancel: () => never() });
  const cases = [
    ["binding ignores abort", () => never(), post("/mcp", INIT), 502, "outcome_unknown"],
    ["binding ignores abort (read)", () => never(), new Request(ORIGIN + EDGE_PATHS.serverMetadata), 502, "upstream_unavailable"],
    ["response body never ends, ignores cancel", () => new Response(stuckStream(), { status: 200 }), new Request(ORIGIN + "/authorize?state=s"),
      502, "outcome_unknown"],
    ["redirect body ignores cancel", () => new Response(stuckStream(), { status: 302, headers: { location: "https://x.example.invalid/" } }),
      new Request(ORIGIN + "/mcp", { method: "DELETE" }), 502, "outcome_unknown"],
  ];
  for (const [name, answer, request, status, error] of cases) {
    const edge = fakeEdge(answer);
    const started = Date.now();
    const alive = setTimeout(() => {}, 2000);
    const response = await handleIngress(request, env(edge), { deadlineMs });
    clearTimeout(alive);
    assert.ok(Date.now() - started < deadlineMs + 500, name + " ended in time");
    assert.deepEqual([response.status, await json(response)], [status, { error }], name);
    assert.equal(edge.calls.length, 1, name + ": one call, no retry");
  }
  // A request body that stalls during admission: nothing was sent, so 408 and no subrequest.
  const edge = fakeEdge();
  const stalled = raw(ORIGIN + "/mcp", "POST", { "content-length": "10", "content-type": "application/json" }, stuckStream());
  const started = Date.now();
  const response = await handleIngress(stalled, env(edge), { deadlineMs });
  assert.ok(Date.now() - started < deadlineMs + 500);
  assert.deepEqual([response.status, await json(response)], [408, { error: "request_timeout" }]);
  assert.equal(edge.calls.length, 0);
});

test("single-instance headers (Content-Type and Host included), hop-by-hop and Connection nominations are refused", async () => {
  const edge = fakeEdge();
  const cases = [
    post("/mcp", INIT, { "content-type": "application/json, text/plain" }),
    post("/mcp", INIT, { "mcp-protocol-version": "2025-06-18, 2025-03-26" }),
    raw(ORIGIN + "/mcp", "DELETE", { host: `${HOST}, other.example.invalid` }),
    post("/mcp", INIT, { "content-type": "application/json, application/json" }),
    post("/mcp", INIT, { connection: "Authorization", authorization: `Bearer ${BEARER}` }),
    post("/mcp", INIT, { connection: "authorization" }),
    post("/mcp", INIT, { connection: "keep-alive, mcp-session-id" }),
    post("/mcp", INIT, { upgrade: "websocket" }),
    post("/mcp", INIT, { te: "trailers" }),
    post("/mcp", INIT, { trailer: "x" }),
    post("/mcp", INIT, { "keep-alive": "timeout=5" }),
    post("/mcp", INIT, { "proxy-authorization": "Basic x" }),
    raw(ORIGIN + "/mcp", "DELETE", { "proxy-connection": "keep-alive" }),
    raw(ORIGIN + "/mcp", "DELETE", { "transfer-encoding": "chunked" }),
  ];
  for (const request of cases) {
    const response = await handleIngress(request, env(edge));
    assert.equal(response.status, 400, JSON.stringify(Object.fromEntries(request.headers)));
  }
  assert.equal(edge.calls.length, 0);
  assert.equal((await handleIngress(post("/mcp", INIT, { connection: "keep-alive" }), env(edge))).status, 200, "plain keep-alive is fine");
  assert.equal(edge.calls.at(-1).headers.connection, undefined, "and is not forwarded");
});

// WHATWG Request construction already removes dot segments and backslashes before a Worker sees request.url; these
// cases only show the checks where a runtime leaves the raw path visible (Cloudflare's behavior to be confirmed live).
test("raw paths, where visible: dot segments, empty segments, encoding, fragments and stray characters never reach the binding", async () => {
  const edge = fakeEdge();
  for (const url of [`https://${HOST}/./mcp`, `https://${HOST}/x/../mcp`, `https://${HOST}//mcp`, `https://${HOST}/mc%70`,
    `https://${HOST}/%2e/mcp`, `https://${HOST}/mcp/`, `https://${HOST}/mcp#frag`, `https://${HOST}/mcp;x`, `https://${HOST}/.well-known/../mcp`]) {
    const response = await handleIngress(raw(url), env(edge));
    assert.ok([400, 404].includes(response.status), url + " " + response.status);
  }
  assert.equal(edge.calls.length, 0);
});

test("no body on GET or DELETE, with or without a Content-Length", async () => {
  const edge = fakeEdge();
  const bytes = () => new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([123, 125])); controller.close(); } });
  for (const request of [raw(ORIGIN + "/mcp", "DELETE", {}, bytes()), raw(ORIGIN + "/mcp", "DELETE", { "content-length": "2" }, bytes()),
    raw(ORIGIN + EDGE_PATHS.serverMetadata, "GET", {}, bytes()), raw(ORIGIN + "/authorize?state=s", "GET", { "content-length": "1" })]) {
    assert.equal((await handleIngress(request, env(edge))).status, 400, request.method + " " + request.url);
  }
  assert.equal(edge.calls.length, 0);
  assert.equal((await handleIngress(raw(ORIGIN + "/mcp", "DELETE", { "content-length": "0" }), env(edge))).status, 200);
});

test("the deadline holds in all five stall cases (10 ms deadline, 60 ms outer race), cancel never awaited", async () => {
  const never = () => new Promise(() => {});
  const stuck = () => new ReadableStream({ pull: () => never(), cancel: () => never() });
  // Emits more than the limit, then stalls; its cancel never settles.
  const overflowing = size => new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(size)); }, pull: () => never(),
    cancel: () => never() });
  const cases = [
    ["inbound body stall", fakeEdge(), raw(ORIGIN + "/mcp", "POST", { "content-length": "10" }, stuck()), [408, 413]],
    ["inbound overflow, cancel never settles", fakeEdge(), raw(ORIGIN + "/mcp", "POST", { "content-length": "100" },
      overflowing(INGRESS_LIMITS.maxBodyBytes + 10)), [408, 413]],
    ["binding ignores AbortSignal", fakeEdge(() => never()), post("/mcp", INIT), [502]],
    ["response body stall", fakeEdge(() => new Response(stuck(), { status: 200 })), post("/mcp", INIT), [502]],
    ["response overflow, cancel never settles", fakeEdge(() => new Response(overflowing(INGRESS_LIMITS.maxResponseBytes + 10), { status: 200 })),
      post("/mcp", INIT), [502]],
  ];
  for (const [name, edge, request, statuses] of cases) {
    const outer = new Promise(resolve => setTimeout(() => resolve("outer race won"), 60));
    const winner = await Promise.race([handleIngress(request, env(edge), { deadlineMs: 10 }), outer]);
    assert.ok(winner instanceof Response, name + ": " + winner);
    assert.ok(statuses.includes(winner.status), name + " " + winner.status);
    if (winner.status === 502) assert.deepEqual(await json(winner), { error: "outcome_unknown" });
  }
});

test("GET /authorize: a query over 2 KiB is refused before the binding; a normal one passes", async () => {
  const edge = fakeEdge(() => new Response("<form></form>", { status: 200, headers: { "content-type": "text/html" } }));
  const long = await handleIngress(new Request(ORIGIN + "/authorize?state=" + "a".repeat(32 * 1024)), env(edge));
  assert.equal(long.status, 400, "over the URL bound");
  const justOver = await handleIngress(new Request(ORIGIN + "/authorize?s=" + "a".repeat(INGRESS_LIMITS.maxQueryLength)), env(edge));
  assert.equal(justOver.status, 414);
  assert.equal(edge.calls.length, 0);
  assert.equal((await handleIngress(new Request(ORIGIN + "/authorize?s=" + "a".repeat(INGRESS_LIMITS.maxQueryLength - 2)), env(edge))).status, 200);
});

test("bodyless statuses: 205, 204 and 304 pass without a body or exception; 1xx is refused", async () => {
  for (const status of [204, 205, 304]) {
    const edge = fakeEdge(() => ({ __proto__: Response.prototype, status, headers: new Headers({ "content-type": "text/plain" }),
      body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1, 2])); c.close(); } }) }));
    const response = await handleIngress(new Request(ORIGIN + "/mcp", { method: "DELETE" }), env(edge));
    assert.equal(response.status, status);
    assert.equal(response.body, null);
  }
  const info = fakeEdge(() => ({ __proto__: Response.prototype, status: 103, headers: new Headers(), body: null }));
  const refused = await handleIngress(new Request(ORIGIN + "/mcp", { method: "DELETE" }), env(info));
  assert.deepEqual([refused.status, await json(refused)], [502, { error: "outcome_unknown" }]);
});

test("redirects: only the edge's 302 from POST /authorize to a registered callback with this host as iss", async () => {
  const iss = encodeURIComponent(ORIGIN);
  const form = () => post("/authorize", "request=r&pairing_code=p", { "content-type": "application/x-www-form-urlencoded" });
  const passes = [`https://claude.ai/api/mcp/auth_callback?code=c&state=s&iss=${iss}`,
    `https://chatgpt.com/connector_platform_oauth_redirect?code=c&state=s&iss=${iss}`];
  for (const location of passes) {
    const edge = fakeEdge(() => new Response(null, { status: 302, headers: { location } }));
    const response = await handleIngress(form(), env(edge));
    assert.deepEqual([response.status, response.headers.get("location")], [302, location]);
  }
  const refuses = [
    [302, `https://claude.ai/api/mcp/other?code=c&iss=${iss}`],
    [302, `https://claude.ai/api/mcp/auth_callback?code=c&iss=${encodeURIComponent("https://evil.example.invalid")}`],
    [302, "https://claude.ai/api/mcp/auth_callback?code=c"],
    [302, `https://claude.ai/api/mcp/auth_callback?code=c&iss=${iss}&iss=${iss}`],
    [302, `https://evil.example.invalid/cb?iss=${iss}`],
    [302, `https://chatgpt.com.evil.example.invalid/cb?iss=${iss}`],
    [302, `http://chatgpt.com/cb?iss=${iss}`],
    [302, `https://user@chatgpt.com/cb?iss=${iss}`],
    [302, `https://chatgpt.com:8443/cb?iss=${iss}`],
    [302, "/relative"],
    [303, `https://claude.ai/api/mcp/auth_callback?code=c&iss=${iss}`],
    [307, `https://claude.ai/api/mcp/auth_callback?code=c&iss=${iss}`],
  ];
  for (const [status, location] of refuses) {
    const edge = fakeEdge(() => new Response(null, { status, headers: { location } }));
    const response = await handleIngress(form(), env(edge));
    assert.deepEqual([response.status, await json(response)], [502, { error: "outcome_unknown" }], `${status} ${location}`);
  }
  const fromGet = fakeEdge(() => new Response(null, { status: 302, headers: { location: passes[0] } }));
  assert.equal((await handleIngress(new Request(ORIGIN + "/authorize?state=s"), env(fromGet))).status, 502, "never from GET");
});

// --- C2.2 (Dot's QA): no late side effect after the deadline ---

const settle = ms => new Promise(resolve => setTimeout(resolve, ms));

test("no upstream call ever after a 408: complete POST bytes without EOF, where cancel ends the pending read", async () => {
  const edge = fakeEdge();
  // Two declared bytes arrive, then no end of stream; cancelling the reader makes the pending read settle as done,
  // which is exactly what used to let the run resume and call the binding after the 408.
  const body = new ReadableStream({ start(c) { c.enqueue(new Uint8Array([123, 125])); }, pull: () => new Promise(() => {}) });
  const response = await handleIngress(raw(ORIGIN + "/mcp", "POST", { "content-length": "2", "content-type": "application/json" }, body),
    env(edge), { deadlineMs: 10 });
  assert.deepEqual([response.status, await json(response)], [408, { error: "request_timeout" }]);
  await settle(60);
  assert.equal(edge.calls.length, 0, "no late call");
});

test("no upstream call after a 408 for stalled zero-body GET and DELETE either", async () => {
  for (const request of [raw(ORIGIN + EDGE_PATHS.serverMetadata, "GET", {}, new ReadableStream({ pull: () => new Promise(() => {}) })),
    raw(ORIGIN + "/mcp", "DELETE", {}, new ReadableStream({ pull: () => new Promise(() => {}) }))]) {
    const edge = fakeEdge();
    const response = await handleIngress(request, env(edge), { deadlineMs: 10 });
    assert.deepEqual([response.status, await json(response)], [408, { error: "request_timeout" }], request.method);
    await settle(60);
    assert.equal(edge.calls.length, 0, request.method + ": no late call");
  }
});

test("a late upstream answer after the 502: its body is never read, is cancelled without waiting, and is left unlocked", async () => {
  for (const hostileCancel of [false, true]) {
    let pulled = 0, cancelled = 0;
    const late = new ReadableStream({ pull(c) { pulled++; c.enqueue(new Uint8Array(8)); },
      cancel() { cancelled++; return hostileCancel ? new Promise(() => {}) : undefined; } }, { highWaterMark: 0 });
    let resolveLate;
    const edge = fakeEdge(() => new Promise(resolve => { resolveLate = () => resolve(new Response(late, { status: 200 })); }));
    const alive = setTimeout(() => {}, 1000);
    const response = await handleIngress(post("/mcp", INIT), env(edge), { deadlineMs: 10 });
    assert.deepEqual([response.status, await json(response)], [502, { error: "outcome_unknown" }]);
    resolveLate();
    await settle(30);
    clearTimeout(alive);
    assert.equal(pulled, 0, "never read");
    assert.equal(cancelled, 1, "cancelled once");
    assert.equal(late.locked, false, "no lock left behind");
    assert.equal(edge.calls.length, 1);
  }
});

test("a response read that settles after the deadline is not used, and its reader is released", async () => {
  let release;
  const slow = new ReadableStream({ pull(c) { return new Promise(resolve => { release = () => { try { c.enqueue(new Uint8Array(4)); c.close(); } catch {} resolve(); }; }); } },
    { highWaterMark: 0 });
  const edge = fakeEdge(() => new Response(slow, { status: 200 }));
  const alive = setTimeout(() => {}, 1000);
  const response = await handleIngress(new Request(ORIGIN + EDGE_PATHS.serverMetadata), env(edge), { deadlineMs: 10 });
  assert.deepEqual([response.status, await json(response)], [502, { error: "upstream_unavailable" }]);
  release?.();
  await settle(30);
  clearTimeout(alive);
  assert.equal(slow.locked, false);
});

test("redirect trust boundary: the Worker checks shape only; the exact registered callback is the edge's check", async () => {
  // An https path under chatgpt.com that no client registered passes the Worker's shape check. The edge refuses any
  // redirect URI other than the client's registered one before it answers 302, so such a 302 never comes from it.
  const location = `https://chatgpt.com/unregistered/path?iss=${encodeURIComponent(ORIGIN)}`;
  const edge = fakeEdge(() => new Response(null, { status: 302, headers: { location } }));
  const response = await handleIngress(post("/authorize", "request=r", { "content-type": "application/x-www-form-urlencoded" }), env(edge));
  assert.equal(response.status, 302);
  const source = await (await import("node:fs/promises")).readFile(new URL("worker.mjs", import.meta.url), "utf8");
  assert.ok(source.replace(/\s*\/\/\s*|\s*\*\s*/g, " ").includes("the edge enforces the exact registered redirect URI"));
});

test("route-specific CSRF evidence survives as sent; joined duplicates fail before VPC", async () => {
  const edge = fakeEdge();
  for(const [path,expected] of [["/authorize",{"origin":ORIGIN,"sec-fetch-site":"same-origin"}],["/token",{"origin":ORIGIN,"sec-fetch-site":"same-origin"}],["/mcp",{"origin":ORIGIN,"sec-fetch-site":"same-origin"}]]){
    const headers={origin:ORIGIN,"sec-fetch-site":"same-origin",referer:ORIGIN+"/secret-query"};
    assert.equal((await handleIngress(post(path,"{}",headers),env(edge))).status,200);
    const sent=edge.calls.at(-1).headers;
    assert.deepEqual(Object.fromEntries(["origin","sec-fetch-site","referer"].filter(k=>k in sent).map(k=>[k,sent[k]])),expected);
  }
  assert.equal((await handleIngress(new Request(ORIGIN+"/authorize",{headers:{origin:ORIGIN,"sec-fetch-site":"same-origin"}}),env(edge))).status,200);
  assert.equal(edge.calls.at(-1).headers.origin,undefined);assert.equal(edge.calls.at(-1).headers["sec-fetch-site"],undefined);
  const before=edge.calls.length;
  for(const header of ["origin","sec-fetch-site"]){
    const values=new Headers({"content-length":"2","content-type":"application/x-www-form-urlencoded"});
    values.append(header,"same-origin");values.append(header,"same-origin");
    assert.equal((await handleIngress(new Request(ORIGIN+"/authorize",{method:"POST",headers:values,body:"{}"}),env(edge))).status,400);
  }
  assert.equal(edge.calls.length,before);
});

test("Worker diagnostics are opt-in and distinguish admission from upstream without request data", async t => {
  const lines = [];
  t.mock.method(console, "log", (...args) => lines.push(args));
  const marker = "PRIVATE-FIXTURE";
  const edge = fakeEdge(() => new Response(marker, { status: 429 }));
  const enabled = env(edge, { INGRESS_HTTP_DIAGNOSTICS: "true" });
  const duplicate = () => post("/mcp", marker, { authorization: marker + ",other" });
  assert.equal((await worker.fetch(duplicate(), env(edge))).status, 400);
  assert.equal((await worker.fetch(duplicate(), enabled)).status, 400);
  assert.equal((await worker.fetch(post("/mcp", marker, { "content-length": "1" }), enabled)).status, 400);
  assert.equal((await worker.fetch(post("/mcp", marker), enabled)).status, 429);
  assert.equal(edge.calls.length, 1);
  assert.deepEqual(lines, [[{ layer: "worker", status: 400, reason: "duplicate" }],
    [{ layer: "worker", status: 400, reason: "length" }], [{ layer: "worker", status: 429, reason: "upstream" }]]);
});

const cutoffAt = Date.parse("2027-01-03T04:00:00Z");
const boundedTest = { AI_OFFICE_TEST_WINDOW: "bounded", AI_OFFICE_TEST_CUTOFF_MS: String(cutoffAt) };

test("bounded Test Worker denies every route at and after cutoff without a running host or an upstream call", async t => {
  const edge = fakeEdge();
  const clock = t.mock.method(Date, "now", () => cutoffAt - 25 * 60000);
  assert.equal((await worker.fetch(post("/mcp", INIT), env(edge, boundedTest))).status, 200);
  assert.equal(edge.calls.length, 1);
  for (const at of [cutoffAt, cutoffAt + 1, cutoffAt + 3600000]) {
    clock.mock.mockImplementation(() => at);
    for (const request of [post("/mcp", INIT), post("/authorize", "fixture"), post("/token", "fixture"),
      new Request(ORIGIN + EDGE_PATHS.serverMetadata)]) {
      const result = await worker.fetch(request, env(edge, boundedTest));
      assert.equal(result.status, 503);
      assert.deepEqual(await json(result), { error: "unavailable" });
    }
  }
  assert.equal(edge.calls.length, 1);
  assert.equal((await worker.fetch(post("/mcp", INIT), env(edge))).status, 200);
  assert.equal(edge.calls.length, 2);
});

test("bounded Test Worker config fails closed for a missing, malformed or unpaired deadline", async () => {
  const edge = fakeEdge();
  for (const bad of [{ AI_OFFICE_TEST_WINDOW: "bounded" }, { AI_OFFICE_TEST_CUTOFF_MS: String(cutoffAt) },
    { ...boundedTest, AI_OFFICE_TEST_WINDOW: "unknown" }, { ...boundedTest, AI_OFFICE_TEST_CUTOFF_MS: cutoffAt },
    { ...boundedTest, AI_OFFICE_TEST_CUTOFF_MS: "2027-01-03T04:00:00Z" },
    { ...boundedTest, AI_OFFICE_TEST_CUTOFF_MS: String(cutoffAt) + " " }]) {
    assert.equal(ingressSettings(env(edge, bad)), null);
    assert.equal((await handleIngress(post("/mcp", INIT), env(edge, bad), { now: () => cutoffAt - 25000 })).status, 503);
  }
  assert.equal(edge.calls.length, 0);
});

test("deadline reached during request body admission prevents any upstream call", async () => {
  const edge = fakeEdge();
  let now = cutoffAt - 25000;
  const body = new ReadableStream({ pull(controller) {
    now = cutoffAt;
    controller.enqueue(new TextEncoder().encode(INIT));
    controller.close();
  } }, { highWaterMark: 0 });
  const request = new Request(ORIGIN + "/mcp", { method: "POST", headers: {
    "content-type": "application/json", "content-length": String(INIT.length),
  }, body, duplex: "half" });
  assert.equal((await handleIngress(request, env(edge, boundedTest), { now: () => now })).status, 503);
  assert.equal(edge.calls.length, 0);
});

test("a response arriving after cutoff is discarded without retry or claimed success", async () => {
  let now = cutoffAt - 25000, cancelled = false;
  const edge = fakeEdge(() => {
    now = cutoffAt;
    return new Response(new ReadableStream({ cancel() { cancelled = true; } }));
  });
  const result = await handleIngress(post("/mcp", INIT), env(edge, boundedTest), { now: () => now });
  assert.equal(result.status, 502);
  assert.deepEqual(await json(result), { error: "outcome_unknown" });
  assert.equal(edge.calls.length, 1);
  assert.equal(cancelled, true);
});
