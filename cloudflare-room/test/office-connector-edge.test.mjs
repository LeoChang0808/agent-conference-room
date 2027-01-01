// The connector edge and its Claude Duet pairing front, offline. No socket,
// port, domain, tunnel, provider or token: requests are plain objects, the
// gateway is the real createOfficeMcpGateway over a fake seat gate, the same
// fake gate answers the edge's trusted inspect, and every bearer is a fixture string.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, link, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CLAUDE_HOSTED_REDIRECT_URI, createConnectorEdge, createFilePairingStore, createMemoryPairingStore, EDGE_PATHS,
  OAUTH_LIMIT_BOUNDS, openPairing, sealPairing } from "../src/office-connector-edge.mjs";
import { runPairingCli } from "../src/office-connector-pairing-cli.mjs";
import { createGatewayNodeListener, createOfficeMcpGateway, GATEWAY_PROTOCOL_VERSIONS } from "../src/office-mcp-gateway.mjs";

const HOST = "office-test.example.invalid";
const ORIGIN = `https://${HOST}`;
const NOW = Date.parse("2030-01-01T00:00:00Z"), MINUTE = 60000, HOUR = 60 * MINUTE;
const CLIENT = "aioffice-duet-test";
const BEARERS = Object.freeze({ claude: "aot_" + "c".repeat(43), grok: "aot_" + "g".repeat(43), dot: "aot_" + "d".repeat(43) });
const ALL = ["office.task:read", "office.task:write", "office.inbox:read", "office.inbox:ack"];
const LATEST = GATEWAY_PROTOCOL_VERSIONS.at(-1);
// Fixture values, not approved limits.
const GATEWAY_LIMITS = { maxBodyBytes: 4096, requestsPerMinute: 30, failedAuthPerMinute: 5, maxSessions: 4,
  maxSessionsPerCredential: 2, maxPendingPerCredential: 3, sessionIdleMs: 600000, sessionMaxMs: 3600000, callTimeoutMs: 1000 };
const OAUTH_LIMITS = { pendingTtlMs: 600000, codeTtlMs: 60000, maxPending: 4, maxAttempts: 3, requestsPerMinute: 60,
  maxFormBytes: 2048, callTimeoutMs: 2000 };
const VERIFIER = "v".repeat(20) + "-verifier-" + "x".repeat(20);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const enc = text => new TextEncoder().encode(text);
const turn = () => new Promise(resolve => setImmediate(resolve));

function counter(seed = 1) {
  let n = seed;
  return size => Buffer.alloc(size, (n++) % 251 + 1);
}

/** The fake seat gate: credentials with a seat, scopes and expiry; revocable; inspect can be held. */
function fakeGate() {
  const creds = new Map(Object.entries(BEARERS).map(([seat, bearer]) => [bearer, { seat, scopes: [...ALL], expiresAt: NOW + 2 * HOUR }]));
  const denied = () => Object.assign(new Error("denied"), { code: "E_UNAUTHENTICATED", status: 401 });
  const check = bearer => { const held = creds.get(bearer); if (!held) throw denied(); return { ...held, scopes: [...held.scopes] }; };
  const gate = { creds, calls: 0, held: [], hold: false,
    inspect: (bearer, options) => {
      gate.calls++;
      if (!gate.hold) return Promise.resolve().then(() => check(bearer));
      return new Promise((resolve, reject) => gate.held.push({ signal: options?.signal,
        release: () => Promise.resolve().then(() => check(bearer)).then(resolve, reject) }));
    },
    revoke: bearer => creds.delete(bearer) };
  for (const op of ["write", "readTask", "readEvent", "readInbox", "ackInbox"]) {
    gate[op] = async bearer => { gate.calls++; check(bearer); return { ok: true }; };
  }
  return gate;
}

function fakeSleep() {
  const waits = [];
  const sleep = (ms, signal) => new Promise(resolve => {
    if (signal?.aborted) return resolve();
    const entry = { fire: resolve };
    signal?.addEventListener("abort", () => resolve(), { once: true });
    waits.push(entry);
  });
  return { sleep, fireAll: () => { for (const entry of waits.splice(0)) entry.fire(); } };
}

function setup({ enabled = true, oauth = true, record, limits = OAUTH_LIMITS, pairings } = {}) {
  const clock = { value: NOW, now: () => clock.value };
  const logs = [];
  const state = { kill: false };
  const gate = fakeGate();
  const timers = fakeSleep();
  const gateway = createOfficeMcpGateway({ enabled: true, killSwitch: () => false, gate, allowedHost: HOST,
    bearerPattern: /^aot_[A-Za-z0-9_-]{43}$/, limits: GATEWAY_LIMITS, now: clock.now,
    sleep: () => new Promise(() => {}) });
  let handled = 0;
  const counted = { handle: request => { handled++; return gateway.handle(request); } };
  const store = pairings ?? createMemoryPairingStore(record ?? null);
  const edge = createConnectorEdge({ enabled, killSwitch: () => typeof state.kill === "function" ? state.kill() : state.kill,
    publicHost: HOST, gateway: counted, now: clock.now, sleep: timers.sleep, random: counter(), log: entry => logs.push(entry),
    oauth: oauth ? { enabled: true, clientId: CLIENT, pairings: store, inspect: gate.inspect, limits } : undefined });
  return { edge, clock, logs, state, gate, timers, pairings: store, handledCount: () => handled };
}

const base = extra => ({ host: HOST, "x-forwarded-proto": "https", ...extra });
const mcp = (bearer, message, extra = {}) => ({ method: "POST", path: "/mcp", headers: base({
  ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), "content-type": "application/json",
  accept: "application/json, text/event-stream", ...extra }), body: enc(JSON.stringify(message)) });
const initialize = { jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: LATEST, capabilities: {}, clientInfo: { name: "fixture", version: "1" } } };
const get = (path, extra = {}) => ({ method: "GET", path, headers: base(extra) });
const form = (path, fields, extra = {}) => ({ method: "POST", path, headers: base({
  "content-type": "application/x-www-form-urlencoded", ...extra }), body: enc(new URLSearchParams(fields).toString()) });
const json = response => JSON.parse(response.body);
const authorizeQuery = (overrides = {}) => "/authorize?" + new URLSearchParams(Object.fromEntries(Object.entries({
  response_type: "code", client_id: CLIENT, redirect_uri: CLAUDE_HOSTED_REDIRECT_URI, code_challenge: CHALLENGE,
  code_challenge_method: "S256", state: "st-Abc123", scope: ALL.join(" "), resource: ORIGIN + "/mcp", ...overrides,
}).filter(([, value]) => value !== null))).toString();
const tokenFields = authCode => ({ grant_type: "authorization_code", code: authCode, redirect_uri: CLAUDE_HOSTED_REDIRECT_URI,
  client_id: CLIENT, code_verifier: VERIFIER });

function sealed({ ttlMs = 10 * MINUTE, bearerExpiresAt = NOW + 2 * HOUR, clientId = CLIENT, seed = 90, bearer = BEARERS.claude } = {}) {
  return sealPairing({ bearer, bearerExpiresAt, clientId, ttlMs, now: () => NOW, random: counter(seed) });
}

async function pageRequestId(edge, query = authorizeQuery()) {
  const response = await edge.handle(get(query));
  assert.equal(response.status, 200, response.body);
  const match = /name="request" value="([A-Za-z0-9_-]{22})"/.exec(response.body);
  assert.ok(match);
  return { id: match[1], response };
}
const submit = (edge, id, code) => edge.handle(form("/authorize", { request: id, pairing_code: code },
  { origin: ORIGIN, "sec-fetch-site": "same-origin" }));
async function authorize(edge, code) {
  const { id } = await pageRequestId(edge);
  return submit(edge, id, code);
}
async function authorized(extra = {}, setupOptions = {}) {
  const { code, record } = sealed(extra);
  const context = setup({ record, ...setupOptions });
  const response = await authorize(context.edge, code);
  assert.equal(response.status, 302, response.body);
  return { ...context, authCode: new URL(response.headers.location).searchParams.get("code") };
}

test("construction refuses a missing gateway, an unfixed host and any OAuth other than Claude's hosted client", () => {
  const ok = { killSwitch: () => false, publicHost: HOST, gateway: { handle: async () => ({}) }, now: () => NOW, sleep: async () => {} };
  assert.doesNotThrow(() => createConnectorEdge(ok));
  for (const publicHost of ["", "Office.example.invalid", "office.example.invalid:443", "localhost", "a_b.example"]) {
    assert.throws(() => createConnectorEdge({ ...ok, publicHost }), TypeError, publicHost);
  }
  assert.throws(() => createConnectorEdge({ ...ok, gateway: {} }), TypeError);
  const oauth = { enabled: true, clientId: CLIENT, pairings: createMemoryPairingStore(), inspect: async () => ({}), limits: OAUTH_LIMITS };
  assert.doesNotThrow(() => createConnectorEdge({ ...ok, oauth }));
  assert.throws(() => createConnectorEdge({ ...ok, sleep: undefined, oauth }), TypeError, "inspect calls need a bound");
  for (const bad of [{ enabled: "true" }, { clientId: "x" }, { inspect: undefined },
    { redirectUri: "https://unrelated.example.invalid/callback" }, { redirectUri: CLAUDE_HOSTED_REDIRECT_URI }, { seat: "claude" },
    { seat: "dot" }, { pairings: { read: async () => null, burn: async () => {} } },
    { limits: { ...OAUTH_LIMITS, maxAttempts: undefined } }, { limits: { ...OAUTH_LIMITS, callTimeoutMs: undefined } },
    { limits: { ...OAUTH_LIMITS, codeTtlMs: OAUTH_LIMIT_BOUNDS.codeTtlMs + 1 } }]) {
    assert.throws(() => createConnectorEdge({ ...ok, oauth: { ...oauth, ...bad } }), TypeError, JSON.stringify(bad));
  }
});

test("default off, kill switch and a throwing kill switch refuse everything without reaching the gateway", async () => {
  for (const enabled of [false, "true", 1]) {
    const { edge, handledCount } = setup({ enabled });
    assert.equal((await edge.handle(mcp(BEARERS.grok, initialize))).status, 503);
    assert.equal((await edge.handle(get(EDGE_PATHS.serverMetadata))).status, 503);
    assert.equal(handledCount(), 0);
  }
  const { edge, state, handledCount } = setup({ record: sealed().record });
  await pageRequestId(edge);
  assert.equal(edge.stats().pending, 1);
  state.kill = true;
  assert.equal((await edge.handle(mcp(BEARERS.grok, initialize))).status, 503);
  assert.equal(edge.stats().pending, 0);
  state.kill = undefined;
  assert.equal((await edge.handle(get(EDGE_PATHS.resourceMetadata))).status, 503);
  state.kill = () => { throw new Error("x"); };
  assert.equal((await edge.handle(get(EDGE_PATHS.resourceMetadata))).status, 503);
  assert.equal(handledCount(), 0);
});

test("exact host, HTTPS from the edge, and an exact path allowlist", async () => {
  const { edge, handledCount } = setup({ oauth: false });
  assert.equal((await edge.handle({ ...mcp(BEARERS.grok, initialize), headers: base({ host: "other.example.invalid" }) })).status, 421);
  assert.equal((await edge.handle({ ...mcp(BEARERS.grok, initialize), headers: base({ host: HOST + ":443" }) })).status, 421);
  const plain = mcp(BEARERS.grok, initialize);
  delete plain.headers["x-forwarded-proto"];
  assert.equal((await edge.handle(plain)).status, 400);
  assert.equal((await edge.handle(mcp(BEARERS.grok, initialize, { "x-forwarded-proto": "http" }))).status, 400);
  assert.equal((await edge.handle(mcp(BEARERS.grok, initialize, { Host: HOST }))).status, 400);
  for (const path of ["/mcp/", "/MCP", "/%6Dcp", "/mcp?x=1", "//mcp", "/mcp#", "/", "/authorize", "/token",
    EDGE_PATHS.serverMetadata, EDGE_PATHS.resourceMetadata, "/.well-known/openid-configuration", "/admin", "/board"]) {
    const response = await edge.handle({ ...mcp(BEARERS.grok, initialize), path });
    assert.equal(response.status, 404, path);
  }
  assert.equal(handledCount(), 0);
});

test("Grok Bot's static bearer reaches the gateway unchanged; the gateway's own refusals stand", async () => {
  const { edge, gate } = setup({ oauth: false });
  const opened = await edge.handle(mcp(BEARERS.grok, initialize));
  assert.equal(opened.status, 200, opened.body);
  assert.match(opened.headers["mcp-session-id"], /^[A-Za-z0-9_-]{22}$/);
  assert.equal(json(opened).result.protocolVersion, LATEST);
  assert.ok(gate.calls >= 1);
  assert.equal((await edge.handle(mcp(BEARERS.grok, initialize, { origin: "https://grok.com" }))).status, 403);
  assert.equal((await edge.handle(mcp(BEARERS.grok, initialize, { cookie: "a=b" }))).status, 400);
  const anonymous = await edge.handle(mcp(null, initialize));
  assert.equal(anonymous.status, 401);
  assert.doesNotMatch(anonymous.headers["www-authenticate"] ?? "", /resource_metadata/, "no OAuth pointer when the OAuth front is off");
  assert.equal((await edge.handle({ ...mcp(BEARERS.grok, initialize), method: "GET", body: undefined })).status, 405);
});

test("with the OAuth front on, a 401 from /mcp points at the protected resource metadata", async () => {
  const { edge } = setup();
  const response = await edge.handle(mcp(null, initialize));
  assert.equal(response.status, 401);
  assert.equal(response.headers["www-authenticate"],
    `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
  const unknown = await edge.handle(mcp("aot_" + "z".repeat(43), initialize));
  assert.equal(unknown.status, 401);
  assert.match(unknown.headers["www-authenticate"], /resource_metadata=/);
});

test("metadata names this host only, S256 only, no registration and no refresh", async () => {
  const { edge } = setup();
  const prm = await edge.handle(get(EDGE_PATHS.resourceMetadata));
  assert.equal(prm.status, 200);
  assert.deepEqual(json(prm), { resource: ORIGIN + "/mcp", authorization_servers: [ORIGIN], scopes_supported: ALL,
    bearer_methods_supported: ["header"] });
  const as = json(await edge.handle(get(EDGE_PATHS.serverMetadata)));
  assert.equal(as.issuer, ORIGIN);
  assert.equal(as.authorization_endpoint, ORIGIN + "/authorize");
  assert.equal(as.token_endpoint, ORIGIN + "/token");
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
  assert.deepEqual(as.grant_types_supported, ["authorization_code"]);
  assert.deepEqual(as.token_endpoint_auth_methods_supported, ["none"]);
  assert.equal(as.registration_endpoint, undefined);
  assert.equal(as.client_id_metadata_document_supported, undefined);
  assert.deepEqual(as.scopes_supported, ALL);
  assert.equal((await edge.handle({ ...get(EDGE_PATHS.serverMetadata), method: "POST" })).status, 405);
  assert.equal((await edge.handle(get(EDGE_PATHS.serverMetadata + "?x=1"))).status, 404);
  assert.equal((await edge.handle(get("/.well-known/oauth-protected-resource"))).status, 404);
});

test("Claude Duet pairing: seat checked before the code and at the exchange, then the gateway accepts the seat", async () => {
  const { code, record } = sealed({ bearerExpiresAt: NOW + 3 * HOUR });
  assert.ok(!JSON.stringify(record).includes(BEARERS.claude), "the record holds no bearer in the clear");
  assert.ok(!JSON.stringify(record).includes(code));
  const { edge, pairings, logs, gate, clock } = setup({ record });
  const page = (await pageRequestId(edge)).response;
  assert.match(page.headers["content-security-policy"], /default-src 'none'; form-action 'self' https:\/\/claude\.ai; frame-ancestors 'none'/);
  assert.equal(page.headers["x-frame-options"], "DENY");
  assert.match(page.body, /Seat: claude/);
  const before = gate.calls;
  const redirected = await authorize(edge, code);
  assert.equal(redirected.status, 302, redirected.body);
  assert.equal(gate.calls, before + 1, "one trusted inspect before the code");
  const location = new URL(redirected.headers.location);
  assert.equal(location.origin + location.pathname, CLAUDE_HOSTED_REDIRECT_URI);
  assert.equal(location.searchParams.get("state"), "st-Abc123");
  assert.equal(location.searchParams.get("iss"), ORIGIN);
  const authCode = location.searchParams.get("code");
  assert.match(authCode, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(await pairings.read(), null, "the pairing is consumed after one use");
  clock.value += 10000;
  const issued = await edge.handle(form("/token", { ...tokenFields(authCode), resource: ORIGIN + "/mcp" }));
  assert.equal(issued.status, 200, issued.body);
  assert.equal(gate.calls, before + 2, "a second trusted inspect at the exchange");
  assert.equal(issued.headers["cache-control"], "no-store");
  const body = json(issued);
  assert.deepEqual(Object.keys(body).sort(), ["access_token", "expires_in", "scope", "token_type"]);
  assert.equal(body.access_token, BEARERS.claude);
  assert.equal(body.token_type, "Bearer");
  assert.equal(body.expires_in, 2 * 3600 - 10, "the gate's expiry, not the operator's label");
  assert.equal(body.scope, ALL.join(" "));
  assert.equal((await edge.handle(form("/token", tokenFields(authCode)))).status, 400, "an authorization code is single use");
  assert.equal((await edge.handle(mcp(body.access_token, initialize))).status, 200);
  assert.equal((await edge.handle(get(authorizeQuery()))).status, 409, "no second sign-in without a new pairing");
  const text = JSON.stringify(logs);
  for (const secret of [BEARERS.claude, code, authCode, VERIFIER, CHALLENGE, "st-Abc123"]) assert.ok(!text.includes(secret));
  assert.ok(logs.every(entry => Object.keys(entry).join() === "request,status,reason"));
});

test("a bearer of another seat, an unknown bearer, a narrowed or short-lived credential never gets a code", async () => {
  for (const [label, bearer, change] of [["dot", BEARERS.dot], ["grok", BEARERS.grok], ["unknown", "aot_" + "u".repeat(43)],
    ["revoked", BEARERS.claude, gate => gate.revoke(BEARERS.claude)],
    ["fewer scopes", BEARERS.claude, gate => gate.creds.get(BEARERS.claude).scopes.pop()],
    ["extra scope", BEARERS.claude, gate => gate.creds.get(BEARERS.claude).scopes.push("office.grant:issue")],
    ["no expiry", BEARERS.claude, gate => { delete gate.creds.get(BEARERS.claude).expiresAt; }],
    ["expiring", BEARERS.claude, gate => { gate.creds.get(BEARERS.claude).expiresAt = NOW + 59000; }],
    ["wrong seat answer", BEARERS.claude, gate => { gate.creds.get(BEARERS.claude).seat = "dot"; }]]) {
    const { code, record } = sealed({ bearer });
    const { edge, gate, pairings } = setup({ record });
    change?.(gate);
    const response = await authorize(edge, code);
    assert.equal(response.status, 403, label);
    assert.equal(response.headers.location, undefined, label);
    assert.equal(edge.stats().codes, 0, label);
    assert.equal(await pairings.read(), null, `${label}: the pairing is spent anyway`);
  }
});

test("two concurrent consents with the same pairing code: exactly one code", async () => {
  const { code, record } = sealed();
  const { edge } = setup({ record });
  const first = await pageRequestId(edge), second = await pageRequestId(edge);
  const results = await Promise.all([submit(edge, first.id, code), submit(edge, second.id, code)]);
  assert.deepEqual(results.map(r => r.status).sort(), [302, 400]);
  assert.equal(edge.stats().codes, 1);
  const many = setup({ record: sealed().record, limits: { ...OAUTH_LIMITS, maxPending: 8 } });
  const ids = [];
  for (let index = 0; index < 8; index++) ids.push((await pageRequestId(many.edge)).id);
  const all = await Promise.all(ids.map(id => submit(many.edge, id, code)));
  assert.equal(all.filter(r => r.status === 302).length, 1);
  assert.equal(many.edge.stats().codes, 1);
});

test("a store that loses the consume race, or a restored copy of a spent pairing, fails closed", async () => {
  const { code, record } = sealed();
  const inner = createMemoryPairingStore(record);
  const racing = { read: inner.read, consume: async () => false };
  const lost = setup({ pairings: racing });
  const response = await authorize(lost.edge, code);
  assert.equal(response.status, 409);
  assert.equal(lost.edge.stats().codes, 0);
  assert.equal(lost.gate.calls, 0, "no inspect after a lost consume");
  const restored = setup({ record });
  const early = await pageRequestId(restored.edge);
  assert.equal((await authorize(restored.edge, code)).status, 302);
  restored.pairings.put(record);
  assert.equal((await restored.edge.handle(get(authorizeQuery()))).status, 409, "a restored spent pairing is not offered");
  assert.equal((await submit(restored.edge, early.id, code)).status, 400, "nor accepted from a page opened earlier");
  assert.equal(restored.edge.stats().codes, 1);
});

test("reading and consuming a pairing is serialized in the process", async () => {
  const { code, record } = sealed();
  const inner = createMemoryPairingStore(record);
  let inFlight = 0, most = 0;
  const slow = { read: async () => {
    inFlight++; most = Math.max(most, inFlight);
    await turn(); await turn();
    const held = await inner.read();
    if (!held) inFlight--; // nothing to consume: this sequence ends here
    return held;
  }, consume: async (id, handle) => { await turn(); const won = await inner.consume(id, handle); inFlight--; return won; } };
  const { edge } = setup({ pairings: slow, limits: { ...OAUTH_LIMITS, maxPending: 6 } });
  const ids = [];
  for (let index = 0; index < 4; index++) ids.push((await pageRequestId(edge)).id);
  inFlight = 0; most = 0;
  const results = await Promise.all(ids.map(id => submit(edge, id, code)));
  assert.equal(results.filter(r => r.status === 302).length, 1);
  assert.equal(most, 1, "never two read-and-consume sequences at once");
});

test("kill switch and revocation during the trusted inspect", async () => {
  {
    const { code, record } = sealed();
    const { edge, gate, state, pairings } = setup({ record });
    gate.hold = true;
    const { id } = await pageRequestId(edge);
    const pending = submit(edge, id, code);
    while (gate.held.length === 0) await turn();
    state.kill = true;
    gate.held[0].release();
    const response = await pending;
    assert.equal(response.status, 503);
    assert.equal(response.headers.location, undefined);
    assert.equal(edge.stats().codes, 0);
    assert.equal(await pairings.read(), null, "the pairing stays spent");
  }
  {
    const { edge, gate, state, authCode } = await authorized();
    gate.hold = true;
    const pending = edge.handle(form("/token", tokenFields(authCode)));
    while (gate.held.length === 0) await turn();
    state.kill = true;
    gate.held[0].release();
    const response = await pending;
    assert.equal(response.status, 503);
    assert.ok(!String(response.body).includes(BEARERS.claude));
  }
  {
    const { edge, gate, authCode } = await authorized();
    gate.revoke(BEARERS.claude);
    const response = await edge.handle(form("/token", tokenFields(authCode)));
    assert.deepEqual([response.status, json(response).error], [400, "invalid_grant"]);
    assert.ok(!response.body.includes(BEARERS.claude));
  }
  {
    const { edge, gate, authCode } = await authorized();
    gate.creds.get(BEARERS.claude).seat = "grok"; // rotated to another seat in between
    assert.equal((await edge.handle(form("/token", tokenFields(authCode)))).status, 400);
  }
  {
    const { code, record } = sealed();
    const { edge, gate, timers } = setup({ record });
    gate.hold = true;
    const { id } = await pageRequestId(edge);
    const pending = submit(edge, id, code);
    while (gate.held.length === 0) await turn();
    timers.fireAll();
    const response = await pending;
    assert.equal(response.status, 403, "an inspect that outlives the bound is a refusal");
    assert.ok(gate.held[0].signal.aborted, "the inspect is told to stop");
  }
});

test("authorize refuses a wrong client or redirect without redirecting, a narrowed scope and a weak request", async () => {
  const { edge } = setup({ record: sealed().record });
  for (const overrides of [{ client_id: "someone-else" }, { client_id: null }, { redirect_uri: null },
    { redirect_uri: "https://claude.ai/api/mcp/auth_callback/" }, { redirect_uri: "https://unrelated.example.invalid/callback" },
    { redirect_uri: "http://localhost:3118/callback" }]) {
    const response = await edge.handle(get(authorizeQuery(overrides)));
    assert.equal(response.status, 400, JSON.stringify(overrides));
    assert.equal(response.headers.location, undefined);
  }
  for (const overrides of [{ code_challenge_method: "plain" }, { code_challenge_method: null }, { code_challenge: "short" },
    { response_type: "token" }, { state: null }, { resource: "https://other.example.invalid/mcp" },
    { scope: "office.task:read" }, { scope: [...ALL, "offline_access"].join(" ") }, { scope: [...ALL, ALL[0]].join(" ") },
    { scope: "" }]) {
    const response = await edge.handle(get(authorizeQuery(overrides)));
    assert.equal(response.status, 400, JSON.stringify(overrides));
    assert.equal(response.headers.location, undefined);
  }
  assert.equal((await edge.handle(get(authorizeQuery() + "&client_id=" + CLIENT))).status, 400, "duplicate parameter");
  assert.equal(edge.stats().pending, 0);
  assert.equal((await edge.handle(get(authorizeQuery({ scope: [...ALL].reverse().join(" ") })))).status, 200, "order does not matter");
  assert.equal((await edge.handle(get(authorizeQuery({ scope: null })))).status, 200, "no scope means all four");
});

test("the consent form needs this page's origin, a live request, and the right code; wrong codes spend the pairing", async () => {
  const { code, record } = sealed();
  const { edge, pairings } = setup({ record });
  const { id } = await pageRequestId(edge);
  for (const headers of [{}, { origin: "https://claude.ai" }, { origin: ORIGIN, "sec-fetch-site": "cross-site" }]) {
    const response = await edge.handle(form("/authorize", { request: id, pairing_code: code }, headers));
    assert.equal(response.status, 403, JSON.stringify(headers));
  }
  const wrong = "aop_" + "A".repeat(22);
  for (let attempt = 1; attempt <= OAUTH_LIMITS.maxAttempts; attempt++) {
    assert.ok(await pairings.read(), "still open before attempt " + attempt);
    assert.equal((await authorize(edge, wrong)).status, 400);
  }
  assert.equal(await pairings.read(), null, "consumed after the attempt limit");
  assert.equal((await edge.handle(get(authorizeQuery()))).status, 409);
  const again = setup({ record: sealed().record });
  const page = await pageRequestId(again.edge);
  assert.equal((await again.edge.handle(form("/authorize", { request: page.id, pairing_code: code, extra: "1" },
    { origin: ORIGIN }))).status, 400);
  assert.equal((await again.edge.handle(form("/authorize", { request: page.id, pairing_code: code },
    { origin: ORIGIN }))).status, 400, "the request ID was spent by the refused form");
});

test("pairing and request lifetimes", async () => {
  const { code, record } = sealed({ ttlMs: 5 * MINUTE });
  const late = setup({ record });
  late.clock.value = NOW + 5 * MINUTE;
  assert.equal((await late.edge.handle(get(authorizeQuery()))).status, 409);
  const stale = setup({ record: sealed().record });
  const { id } = await pageRequestId(stale.edge);
  stale.clock.value += OAUTH_LIMITS.pendingTtlMs;
  assert.equal((await stale.edge.handle(form("/authorize", { request: id, pairing_code: code }, { origin: ORIGIN }))).status, 400);
  const full = setup({ record: sealed().record });
  for (let index = 0; index < OAUTH_LIMITS.maxPending; index++) await pageRequestId(full.edge);
  assert.equal((await full.edge.handle(get(authorizeQuery()))).status, 429);
});

test("token endpoint: PKCE, client, redirect, expiry, grant type and browser calls", async () => {
  {
    const { edge, authCode } = await authorized();
    const response = await edge.handle(form("/token", { ...tokenFields(authCode), code_verifier: "w".repeat(43) }));
    assert.deepEqual([response.status, json(response).error], [400, "invalid_grant"]);
    assert.equal((await edge.handle(form("/token", tokenFields(authCode)))).status, 400, "a wrong verifier spends the code");
  }
  for (const [change, status, error] of [[{ client_id: "someone-else" }, 401, "invalid_client"],
    [{ redirect_uri: "https://unrelated.example.invalid/callback" }, 400, "invalid_grant"],
    [{ resource: "https://x.example/mcp" }, 400, "invalid_grant"],
    [{ grant_type: "refresh_token" }, 400, "unsupported_grant_type"], [{ grant_type: "client_credentials" }, 400, "unsupported_grant_type"]]) {
    const { edge, authCode } = await authorized();
    const response = await edge.handle(form("/token", { ...tokenFields(authCode), ...change }));
    assert.deepEqual([response.status, json(response).error], [status, error], JSON.stringify(change));
  }
  {
    const { edge, authCode } = await authorized();
    assert.equal((await edge.handle(form("/token", tokenFields(authCode), { origin: "https://claude.ai" }))).status, 400);
    assert.equal((await edge.handle(form("/token", tokenFields(authCode), { authorization: "Basic eA==" }))).status, 401);
    assert.equal((await edge.handle({ ...form("/token", tokenFields(authCode)), headers: base({ "content-type": "application/json" }),
      body: enc(JSON.stringify(tokenFields(authCode))) })).status, 400);
    assert.equal((await edge.handle({ ...form("/token", tokenFields(authCode)), method: "GET" })).status, 405);
  }
  {
    const { edge, authCode, clock } = await authorized();
    clock.value += OAUTH_LIMITS.codeTtlMs;
    assert.equal((await edge.handle(form("/token", tokenFields(authCode)))).status, 400, "an old code is refused");
  }
  {
    const { edge, authCode, gate } = await authorized();
    gate.creds.get(BEARERS.claude).expiresAt = NOW + 30000;
    assert.equal((await edge.handle(form("/token", tokenFields(authCode)))).status, 400, "a credential about to expire is not handed out");
  }
});

test("rate limit on the OAuth routes only", async () => {
  const { edge } = setup({ limits: { ...OAUTH_LIMITS, requestsPerMinute: 2 } });
  assert.equal((await edge.handle(get(EDGE_PATHS.serverMetadata))).status, 200);
  assert.equal((await edge.handle(get(EDGE_PATHS.serverMetadata))).status, 200);
  assert.equal((await edge.handle(get(EDGE_PATHS.serverMetadata))).status, 429);
  assert.equal((await edge.handle(mcp(BEARERS.grok, initialize))).status, 200, "the gateway keeps its own limits");
});

test("sealed pairings open only with their code, client and time", () => {
  const { code, record } = sealed();
  assert.equal(record.seat, "claude");
  const opened = openPairing(record, code, { clientId: CLIENT, now: () => NOW });
  assert.deepEqual(opened, { bearer: BEARERS.claude, expiresAt: NOW + 2 * HOUR });
  const refuse = (rec, c, options) => assert.throws(() => openPairing(rec, c, { clientId: CLIENT, now: () => NOW, ...options }),
    /E_PAIRING/);
  refuse(record, "aop_" + "B".repeat(22));
  refuse({ ...record, seat: "dot" }, code, {});
  refuse(record, code, { clientId: "another-client" });
  refuse(record, code, { now: () => record.expiresAt });
  refuse({ ...record, expiresAt: record.expiresAt + HOUR }, code, {});
  refuse({ ...record, data: Buffer.from("x").toString("base64url") }, code, {});
  assert.throws(() => sealed({ ttlMs: 15 * MINUTE + 1 }), TypeError);
  assert.throws(() => sealed({ bearerExpiresAt: NOW + 10 * MINUTE }), TypeError);
  assert.throws(() => sealed({ bearer: "syn-seat_" + "a".repeat(43) }), TypeError);
  assert.notEqual(sealed({ seed: 7 }).code, code);
});

test("memory store consumes exactly the record it handed out, once", async () => {
  const { record } = sealed();
  const store = createMemoryPairingStore(record);
  const held = await store.read();
  assert.equal(await store.consume("other-id-xxxxxxxxxxxxxx", held.handle), false);
  store.put(record);
  assert.equal(await store.consume(record.id, held.handle), false, "a replacement with the same ID is not the record read");
  const fresh = await store.read();
  const results = await Promise.all([store.consume(record.id, fresh.handle), store.consume(record.id, fresh.handle)]);
  assert.deepEqual(results.sort(), [false, true]);
  assert.equal(await store.read(), null);
});

test("file pairing store: private file and directory only, exact consume, replacement fails closed", async () => {
  const root = await mkdtemp(join(tmpdir(), "edgepairA1"));
  try {
    const dir = join(root, "pairing");
    await mkdir(dir, { mode: 0o700 });
    const path = join(dir, "pairing.json");
    const { record } = sealed();
    const store = createFilePairingStore(path);
    assert.equal(await store.read(), null);
    await writeFile(path, JSON.stringify(record), { mode: 0o600 });
    for (const mode of [0o644, 0o640, 0o400, 0o700]) {
      await chmod(path, mode);
      assert.equal(await store.read(), null, mode.toString(8));
    }
    await chmod(path, 0o600);
    assert.equal((await store.read()).record.id, record.id);
    await chmod(dir, 0o755);
    assert.equal(await store.read(), null, "a directory others can open is refused");
    await chmod(dir, 0o700);
    const hard = join(dir, "hard.json");
    await link(path, hard);
    assert.equal(await store.read(), null, "a hard-linked file is refused");
    await rm(hard);
    const soft = join(dir, "soft.json");
    await symlink(path, soft);
    assert.equal(await createFilePairingStore(soft).read(), null, "a symbolic link is refused");
    await rm(soft);

    const held = await store.read();
    assert.equal(await store.consume("other-id-xxxxxxxxxxxxxx", held.handle), false);
    const aside = (await readdir(dir)).filter(name => name.startsWith(".pairing-consumed-"));
    assert.equal(aside.length, 1, "the wrong-ID file is moved aside, not deleted");
    assert.equal(await store.read(), null);

    // A replacement in between, same content and size: deleted and rewritten (the inode number may be reused),
    // or written aside and renamed over, with its modification time set back. Either fails closed.
    for (const replace of [async () => { await rm(path); await writeFile(path, JSON.stringify(record), { mode: 0o600 }); },
      async () => { const tmp = join(dir, "tmp.json"); await writeFile(tmp, JSON.stringify(record), { mode: 0o600 });
        const { rename } = await import("node:fs/promises"); await rename(tmp, path); }]) {
      await writeFile(path, JSON.stringify(record), { mode: 0o600 });
      const first = await store.read();
      const { atime, mtime } = await stat(path);
      await new Promise(resolve => setTimeout(resolve, 5));
      await replace();
      await utimes(path, atime, mtime);
      assert.equal(await store.consume(record.id, first.handle), false, "a replacement written in between fails closed");
    }
    assert.equal((await readdir(dir)).filter(name => name.startsWith(".pairing-consumed-")).length, 3, "nothing deleted");

    await writeFile(path, JSON.stringify(record), { mode: 0o600 });
    const current = await store.read();
    const results = await Promise.all([store.consume(record.id, current.handle), store.consume(record.id, current.handle)]);
    assert.deepEqual(results.sort(), [false, true]);
    assert.equal(await store.read(), null);
    assert.equal((await readdir(dir)).filter(name => name.startsWith(".pairing-consumed-")).length, 3, "the winner removed its file");
    assert.throws(() => createFilePairingStore("relative.json"), TypeError);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the edge over a file store: one winner among concurrent consents", async () => {
  const root = await mkdtemp(join(tmpdir(), "edgefileC3"));
  try {
    await chmod(root, 0o700);
    const path = join(root, "pairing.json");
    const { code, record } = sealed();
    await writeFile(path, JSON.stringify(record), { mode: 0o600 });
    const { edge } = setup({ pairings: createFilePairingStore(path), limits: { ...OAUTH_LIMITS, maxPending: 6 } });
    const ids = [];
    for (let index = 0; index < 6; index++) ids.push((await pageRequestId(edge)).id);
    const results = await Promise.all(ids.map(id => submit(edge, id, code)));
    assert.equal(results.filter(r => r.status === 302).length, 1);
    assert.equal(edge.stats().codes, 1);
    assert.deepEqual(await readdir(root), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("operator pairing command writes one private record and the code only to a separate private code file", async () => {
  const root = await mkdtemp(join(tmpdir(), "edgecliB2"));
  try {
    await chmod(root, 0o700);
    const codes = join(root, "codes"), pair = join(root, "pair");
    await mkdir(pair, { mode: 0o700 });
    await mkdir(codes, { mode: 0o700 });
    await chmod(codes, 0o700);
    const bearerFile = join(root, "bearer"), out = join(pair, "pairing.json"), codeOut = join(codes, "code.json");
    await writeFile(bearerFile, BEARERS.claude + "\n", { mode: 0o600 });
    const printed = [];
    const args = ["seal", "--client-id", CLIENT, "--bearer-file", bearerFile, "--bearer-expires-at", "2030-01-01T02:00:00Z",
      "--out", out, "--code-out", codeOut, "--ttl-minutes", "10"];
    const result = await runPairingCli(args, { now: () => NOW, write: text => printed.push(text) });
    assert.equal(printed.length, 1);
    assert.doesNotMatch(printed[0], /aop_/, "the code is never printed");
    assert.ok(printed[0].includes(codeOut) && printed[0].includes("Claude seat only"));
    assert.equal(result.codePath, codeOut);
    assert.equal((await stat(codeOut)).mode & 0o777, 0o600);
    const { code, seat } = JSON.parse(await readFile(codeOut, "utf8"));
    assert.equal(seat, "claude");
    assert.match(code, /^aop_[A-Za-z0-9_-]{22}$/);
    assert.equal((await stat(out)).mode & 0o777, 0o600);
    const record = JSON.parse(await readFile(out, "utf8"));
    assert.equal(record.id, result.id);
    assert.ok(!JSON.stringify(record).includes(BEARERS.claude));
    assert.ok(!JSON.stringify(record).includes(code), "the record never holds the code");
    assert.equal(openPairing(record, code, { clientId: CLIENT, now: () => NOW }).bearer, BEARERS.claude);
    const quiet = { now: () => NOW, write: () => {} };
    await assert.rejects(runPairingCli(args.map(a => a === codeOut ? join(codes, "other.json") : a), quiet), { code: "EEXIST" });
    const second = args.map(a => a === out ? join(pair, "second.json") : a === codeOut ? join(codes, "second.json") : a);
    for (const mode of [0o640, 0o400, 0o700]) {
      await chmod(bearerFile, mode);
      await assert.rejects(runPairingCli(second, quiet), /E_BEARER_FILE/, mode.toString(8));
    }
    await chmod(bearerFile, 0o600);
    const hard = join(root, "bearer-link");
    await link(bearerFile, hard);
    await assert.rejects(runPairingCli(second, quiet), /E_BEARER_FILE/, "a hard-linked bearer file is refused");
    await rm(hard);
    const open = join(root, "open");
    await mkdir(open, { mode: 0o755 });
    await chmod(open, 0o755);
    await assert.rejects(runPairingCli(second.map(a => a === join(pair, "second.json") ? join(open, "p.json") : a), quiet), /E_OUT_DIR/);
    await assert.rejects(runPairingCli(second.map(a => a === join(codes, "second.json") ? join(open, "c.json") : a), quiet), /E_CODE_DIR/);
    for (const bad of [["seal"], [...second, "--extra", "1"], ["issue", ...second.slice(1)], [...second, "--seat", "claude"],
      second.map(a => a === "10" ? "16" : a), second.map(a => a === bearerFile ? "bearer" : a),
      second.filter((a, i) => a !== "--code-out" && second[i - 1] !== "--code-out"),
      second.map(a => a === join(codes, "second.json") ? "code.json" : a),
      second.map(a => a === join(codes, "second.json") ? join(pair, "code.json") : a)]) {
      await assert.rejects(runPairingCli(bad, quiet), /E_USAGE/, JSON.stringify(bad));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the gateway's Node listener serves the edge, including a browser GET with no body", async () => {
  const { edge } = setup({ record: sealed().record });
  const listener = createGatewayNodeListener(edge, { maxBodyBytes: 4096, bodyTimeoutMs: 1000, maxHeaderCount: 32 });
  const call = (method, url, headers, body) => new Promise(resolve => {
    const req = Readable.from(body ? [Buffer.from(body)] : []);
    Object.assign(req, { method, url, rawHeaders: Object.entries(headers).flat() });
    const res = { writeHead(status, h) { this.status = status; this.headers = h; },
      end(b) { resolve({ status: this.status, headers: this.headers, body: b }); } };
    listener(req, res);
  });
  const page = await call("GET", authorizeQuery(), { Host: HOST, "X-Forwarded-Proto": "https", Accept: "text/html",
    "Sec-Fetch-Site": "none", "Upgrade-Insecure-Requests": "1", Connection: "keep-alive" });
  assert.equal(page.status, 200);
  const payload = JSON.stringify(initialize);
  const opened = await call("POST", "/mcp", { Host: HOST, "X-Forwarded-Proto": "https", Authorization: `Bearer ${BEARERS.grok}`,
    "Content-Type": "application/json", Accept: "application/json, text/event-stream", "Content-Length": String(payload.length),
    Connection: "keep-alive" }, payload);
  assert.equal(opened.status, 200, opened.body);
});

test("the example tunnel ingress matches exactly the edge paths", async () => {
  const text = await readFile(fileURLToPath(new URL("../../tests/portable-connector-edge/cloudflared-config.example.yml",
    import.meta.url)), "utf8");
  assert.doesNotMatch(text, /noTLSVerify:\s*true/);
  assert.doesNotMatch(text, /disableChunkedEncoding|http2Origin:\s*false|^\s*tls/m);
  const hostname = /hostname:\s*(\S+)/.exec(text)[1];
  assert.equal(hostname, HOST);
  const mcpOnly = new RegExp(/path:\s*(\S+)\s*#\s*grok-only/.exec(text)[1]);
  const full = new RegExp(/path:\s*(\S+)\s*#\s*duet-oauth/.exec(text)[1]);
  assert.ok(mcpOnly.test("/mcp"));
  for (const path of Object.values(EDGE_PATHS)) assert.ok(full.test(path), path);
  for (const path of ["/mcp/", "/mcpx", "/x/mcp", "/.well-known/openid-configuration", "/authorize/x", "/token2", "/",
    "/.well-known/oauth-protected-resource", "/board", "/snapshot"]) {
    assert.ok(!mcpOnly.test(path) && !full.test(path), path);
  }
  assert.match(text, /service:\s*http_status:404\s*$/m);
  assert.match(text, /service:\s*http:\/\/office-connector-edge:8790/);
});
