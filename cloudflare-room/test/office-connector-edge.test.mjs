// The connector edge and its Claude Duet pairing front, offline. No socket,
// port, domain, tunnel, provider or token: requests are plain objects, the
// gateway is the real createOfficeMcpGateway over a fake seat gate, and every
// bearer is a fixture string.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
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
  maxFormBytes: 2048 };
const VERIFIER = "v".repeat(20) + "-verifier-" + "x".repeat(20);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const enc = text => new TextEncoder().encode(text);

function counter(seed = 1) {
  let n = seed;
  return size => Buffer.alloc(size, (n++) % 251 + 1);
}

function fakeGate() {
  const creds = new Map(Object.entries(BEARERS).map(([seat, bearer]) => [bearer, { seat, scopes: [...ALL] }]));
  const denied = () => Object.assign(new Error("denied"), { code: "E_UNAUTHENTICATED", status: 401 });
  const check = bearer => { const held = creds.get(bearer); if (!held) throw denied(); return held; };
  const gate = { calls: 0, inspect: async bearer => { gate.calls++; return check(bearer); } };
  for (const op of ["write", "readTask", "readEvent", "readInbox", "ackInbox"]) {
    gate[op] = async bearer => { gate.calls++; check(bearer); return { ok: true }; };
  }
  return gate;
}

function setup({ enabled = true, oauth = true, record, limits = OAUTH_LIMITS } = {}) {
  const clock = { value: NOW, now: () => clock.value };
  const logs = [], gatewayLogs = [];
  const state = { kill: false };
  const gate = fakeGate();
  const gateway = createOfficeMcpGateway({ enabled: true, killSwitch: () => state.kill, gate, allowedHost: HOST,
    bearerPattern: /^aot_[A-Za-z0-9_-]{43}$/, limits: GATEWAY_LIMITS, now: clock.now,
    sleep: () => new Promise(() => {}), log: entry => gatewayLogs.push(entry) });
  let handled = 0;
  const counted = { handle: request => { handled++; return gateway.handle(request); } };
  const pairings = createMemoryPairingStore(record ?? null);
  const edge = createConnectorEdge({ enabled, killSwitch: () => state.kill, publicHost: HOST, gateway: counted,
    now: clock.now, random: counter(), log: entry => logs.push(entry),
    oauth: oauth ? { enabled: true, seat: "claude", clientId: CLIENT, redirectUri: CLAUDE_HOSTED_REDIRECT_URI, pairings, limits }
      : undefined });
  return { edge, clock, logs, gatewayLogs, state, gate, pairings, handledCount: () => handled };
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

function sealed({ ttlMs = 10 * MINUTE, bearerExpiresAt = NOW + 2 * HOUR, seat = "claude", clientId = CLIENT, seed = 90 } = {}) {
  return sealPairing({ bearer: BEARERS.claude, bearerExpiresAt, seat, clientId, ttlMs, now: () => NOW, random: counter(seed) });
}

async function pageRequestId(edge, query = authorizeQuery()) {
  const response = await edge.handle(get(query));
  assert.equal(response.status, 200, response.body);
  const match = /name="request" value="([A-Za-z0-9_-]{22})"/.exec(response.body);
  assert.ok(match);
  return { id: match[1], response };
}

async function authorize(edge, code) {
  const { id } = await pageRequestId(edge);
  return edge.handle(form("/authorize", { request: id, pairing_code: code }, { origin: ORIGIN, "sec-fetch-site": "same-origin" }));
}

test("construction refuses a missing gateway, an unfixed host and incomplete OAuth", () => {
  const ok = { killSwitch: () => false, publicHost: HOST, gateway: { handle: async () => ({}) }, now: () => NOW };
  assert.doesNotThrow(() => createConnectorEdge(ok));
  for (const publicHost of ["", "Office.example.invalid", "office.example.invalid:443", "localhost", "a_b.example"]) {
    assert.throws(() => createConnectorEdge({ ...ok, publicHost }), TypeError, publicHost);
  }
  assert.throws(() => createConnectorEdge({ ...ok, gateway: {} }), TypeError);
  const oauth = { enabled: true, seat: "claude", clientId: CLIENT, redirectUri: CLAUDE_HOSTED_REDIRECT_URI,
    pairings: createMemoryPairingStore(), limits: OAUTH_LIMITS };
  assert.doesNotThrow(() => createConnectorEdge({ ...ok, oauth }));
  for (const bad of [{ enabled: "true" }, { seat: "dot" }, { clientId: "x" }, { redirectUri: "http://claude.ai/api/mcp/auth_callback" },
    { redirectUri: CLAUDE_HOSTED_REDIRECT_URI + "?x=1" }, { redirectUri: "https://claude.ai/api/mcp/auth_callback#f" },
    { pairings: {} }, { limits: { ...OAUTH_LIMITS, maxAttempts: undefined } },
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
  const throwing = createConnectorEdge({ enabled: true, killSwitch: () => { throw new Error("x"); }, publicHost: HOST,
    gateway: { handle: () => assert.fail("gateway reached") }, now: () => NOW });
  assert.equal((await throwing.handle(mcp(BEARERS.grok, initialize))).status, 503);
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
  assert.ok(!as.scopes_supported.includes("offline_access"));
  assert.equal((await edge.handle({ ...get(EDGE_PATHS.serverMetadata), method: "POST" })).status, 405);
  assert.equal((await edge.handle(get(EDGE_PATHS.serverMetadata + "?x=1"))).status, 404);
  assert.equal((await edge.handle(get("/.well-known/oauth-protected-resource"))).status, 404);
});

test("Claude Duet pairing: consent with the one-time code, code for token with PKCE, then the gateway accepts the seat", async () => {
  const { code, record } = sealed();
  assert.ok(!JSON.stringify(record).includes(BEARERS.claude), "the record holds no bearer in the clear");
  assert.ok(!JSON.stringify(record).includes(code));
  const { edge, pairings, logs } = setup({ record });
  const page = (await pageRequestId(edge)).response;
  assert.match(page.headers["content-security-policy"], /default-src 'none'; form-action 'self' https:\/\/claude\.ai; frame-ancestors 'none'/);
  assert.equal(page.headers["x-frame-options"], "DENY");
  assert.match(page.body, /Seat: claude/);
  const redirected = await authorize(edge, code);
  assert.equal(redirected.status, 302, redirected.body);
  const location = new URL(redirected.headers.location);
  assert.equal(location.origin + location.pathname, CLAUDE_HOSTED_REDIRECT_URI);
  assert.equal(location.searchParams.get("state"), "st-Abc123");
  assert.equal(location.searchParams.get("iss"), ORIGIN);
  const authCode = location.searchParams.get("code");
  assert.match(authCode, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(await pairings.read(), null, "the pairing is burned after one use");
  const exchange = fields => edge.handle(form("/token", { grant_type: "authorization_code", code: authCode,
    redirect_uri: CLAUDE_HOSTED_REDIRECT_URI, client_id: CLIENT, code_verifier: VERIFIER, resource: ORIGIN + "/mcp", ...fields }));
  const issued = await exchange({});
  assert.equal(issued.status, 200, issued.body);
  assert.equal(issued.headers["cache-control"], "no-store");
  const body = json(issued);
  assert.deepEqual(Object.keys(body).sort(), ["access_token", "expires_in", "scope", "token_type"]);
  assert.equal(body.access_token, BEARERS.claude);
  assert.equal(body.token_type, "Bearer");
  assert.equal(body.expires_in, 2 * 3600);
  assert.equal(body.refresh_token, undefined);
  assert.equal((await exchange({})).status, 400, "an authorization code is single use");
  const opened = await edge.handle(mcp(body.access_token, initialize));
  assert.equal(opened.status, 200);
  assert.equal((await edge.handle(get(authorizeQuery()))).status, 409, "no second sign-in without a new pairing");
  const text = JSON.stringify(logs);
  for (const secret of [BEARERS.claude, code, authCode, VERIFIER, CHALLENGE, "st-Abc123"]) assert.ok(!text.includes(secret));
  assert.ok(logs.every(entry => Object.keys(entry).join() === "request,status,reason"));
});

test("authorize refuses a wrong client or redirect without redirecting, and a weak request", async () => {
  const { edge } = setup({ record: sealed().record });
  for (const overrides of [{ client_id: "someone-else" }, { client_id: null },
    { redirect_uri: "https://claude.ai/api/mcp/auth_callback/" }, { redirect_uri: "https://evil.example/cb" }]) {
    const response = await edge.handle(get(authorizeQuery(overrides)));
    assert.equal(response.status, 400, JSON.stringify(overrides));
    assert.equal(response.headers.location, undefined);
  }
  for (const overrides of [{ code_challenge_method: "plain" }, { code_challenge_method: null }, { code_challenge: "short" },
    { response_type: "token" }, { state: null }, { resource: "https://other.example.invalid/mcp" },
    { scope: "office.task:read offline_access" }, { scope: "office.task:read office.task:read" }, { scope: "" }]) {
    const response = await edge.handle(get(authorizeQuery(overrides)));
    assert.equal(response.status, 400, JSON.stringify(overrides));
    assert.equal(response.headers.location, undefined);
  }
  assert.equal((await edge.handle(get(authorizeQuery() + "&client_id=" + CLIENT))).status, 400, "duplicate parameter");
  assert.equal(edge.stats().pending, 0);
});

test("the consent form needs this page's origin, a live request, and the right code; wrong codes burn the pairing", async () => {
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
    const response = await authorize(edge, wrong);
    assert.equal(response.status, 400);
  }
  assert.equal(await pairings.read(), null, "burned after the attempt limit");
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
  async function fresh(extra = {}) {
    const { code, record } = sealed(extra);
    const context = setup({ record });
    const location = new URL((await authorize(context.edge, code)).headers.location);
    return { ...context, authCode: location.searchParams.get("code") };
  }
  const fields = authCode => ({ grant_type: "authorization_code", code: authCode, redirect_uri: CLAUDE_HOSTED_REDIRECT_URI,
    client_id: CLIENT, code_verifier: VERIFIER });
  {
    const { edge, authCode } = await fresh();
    const response = await edge.handle(form("/token", { ...fields(authCode), code_verifier: "w".repeat(43) }));
    assert.deepEqual([response.status, json(response).error], [400, "invalid_grant"]);
    assert.equal((await edge.handle(form("/token", fields(authCode)))).status, 400, "a wrong verifier spends the code");
  }
  for (const [change, status, error] of [[{ client_id: "someone-else" }, 401, "invalid_client"],
    [{ redirect_uri: "https://evil.example/cb" }, 400, "invalid_grant"], [{ resource: "https://x.example/mcp" }, 400, "invalid_grant"],
    [{ grant_type: "refresh_token" }, 400, "unsupported_grant_type"], [{ grant_type: "client_credentials" }, 400, "unsupported_grant_type"]]) {
    const { edge, authCode } = await fresh();
    const response = await edge.handle(form("/token", { ...fields(authCode), ...change }));
    assert.deepEqual([response.status, json(response).error], [status, error], JSON.stringify(change));
  }
  {
    const { edge, authCode } = await fresh();
    assert.equal((await edge.handle(form("/token", fields(authCode), { origin: "https://claude.ai" }))).status, 400);
    assert.equal((await edge.handle(form("/token", fields(authCode), { authorization: "Basic eA==" }))).status, 401);
    assert.equal((await edge.handle({ ...form("/token", fields(authCode)), headers: base({ "content-type": "application/json" }),
      body: enc(JSON.stringify(fields(authCode))) })).status, 400);
    assert.equal((await edge.handle({ ...form("/token", fields(authCode)), method: "GET" })).status, 405);
  }
  {
    const { edge, authCode, clock } = await fresh();
    clock.value += OAUTH_LIMITS.codeTtlMs;
    assert.equal((await edge.handle(form("/token", fields(authCode)))).status, 400, "an old code is refused");
  }
  {
    const { edge, authCode, clock } = await fresh({ ttlMs: MINUTE, bearerExpiresAt: NOW + 90000 });
    clock.value = NOW + 40000;
    assert.equal((await edge.handle(form("/token", fields(authCode)))).status, 400, "a bearer about to expire is not handed out");
  }
});

test("rate limit on the OAuth routes only", async () => {
  const { edge } = setup({ limits: { ...OAUTH_LIMITS, requestsPerMinute: 2 } });
  assert.equal((await edge.handle(get(EDGE_PATHS.serverMetadata))).status, 200);
  assert.equal((await edge.handle(get(EDGE_PATHS.serverMetadata))).status, 200);
  assert.equal((await edge.handle(get(EDGE_PATHS.serverMetadata))).status, 429);
  assert.equal((await edge.handle(mcp(BEARERS.grok, initialize))).status, 200, "the gateway keeps its own limits");
});

test("sealed pairings open only with their code, seat, client and time", () => {
  const { code, record } = sealed();
  const opened = openPairing(record, code, { seat: "claude", clientId: CLIENT, now: () => NOW });
  assert.deepEqual(opened, { bearer: BEARERS.claude, expiresAt: NOW + 2 * HOUR });
  const refuse = (rec, c, options) => assert.throws(() => openPairing(rec, c, { seat: "claude", clientId: CLIENT,
    now: () => NOW, ...options }), /E_PAIRING/);
  refuse(record, "aop_" + "B".repeat(22));
  refuse(record, code, { seat: "grok" });
  refuse(record, code, { clientId: "another-client" });
  refuse(record, code, { now: () => record.expiresAt });
  refuse({ ...record, expiresAt: record.expiresAt + HOUR }, code, {});
  refuse({ ...record, data: Buffer.from("x").toString("base64url") }, code, {});
  assert.throws(() => sealed({ ttlMs: 15 * MINUTE + 1 }), TypeError);
  assert.throws(() => sealed({ bearerExpiresAt: NOW + 10 * MINUTE }), TypeError);
  assert.throws(() => sealed({ seat: "dot" }), TypeError);
  assert.throws(() => sealPairing({ bearer: "syn-seat_" + "a".repeat(43), bearerExpiresAt: NOW + HOUR, seat: "claude",
    clientId: CLIENT, ttlMs: MINUTE, now: () => NOW }), TypeError);
  const other = sealed({ seed: 7 });
  assert.notEqual(other.code, code);
});

test("file pairing store reads only a private regular file and burns it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "edgepairA1"));
  try {
    const path = join(dir, "pairing.json");
    const store = createFilePairingStore(path);
    assert.equal(await store.read(), null);
    await writeFile(path, JSON.stringify(sealed().record), { mode: 0o644 });
    await chmod(path, 0o644);
    assert.equal(await store.read(), null, "a group- or world-readable file is ignored");
    await chmod(path, 0o600);
    assert.equal((await store.read()).seat, "claude");
    const link = join(dir, "link.json");
    await symlink(path, link);
    assert.equal(await createFilePairingStore(link).read().catch(() => "refused"), "refused");
    await store.burn();
    assert.equal(await store.read(), null);
    assert.throws(() => createFilePairingStore("relative.json"), TypeError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("operator pairing command writes one private record and shows the code once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "edgecliB2"));
  try {
    const bearerFile = join(dir, "bearer"), out = join(dir, "pairing.json");
    await writeFile(bearerFile, BEARERS.claude + "\n", { mode: 0o600 });
    const printed = [];
    const args = ["seal", "--seat", "claude", "--client-id", CLIENT, "--bearer-file", bearerFile,
      "--bearer-expires-at", "2030-01-01T02:00:00Z", "--out", out, "--ttl-minutes", "10"];
    const result = await runPairingCli(args, { now: () => NOW, write: text => printed.push(text) });
    assert.equal(printed.length, 1);
    const code = /(aop_[A-Za-z0-9_-]{22})/.exec(printed[0])[1];
    assert.equal((await stat(out)).mode & 0o777, 0o600);
    const record = JSON.parse(await readFile(out, "utf8"));
    assert.equal(record.id, result.id);
    assert.ok(!JSON.stringify(record).includes(BEARERS.claude));
    assert.equal(openPairing(record, code, { seat: "claude", clientId: CLIENT, now: () => NOW }).bearer, BEARERS.claude);
    await assert.rejects(runPairingCli(args, { now: () => NOW, write: () => {} }), { code: "EEXIST" });
    await chmod(bearerFile, 0o640);
    await assert.rejects(runPairingCli(args.map(a => a === out ? join(dir, "second.json") : a), { now: () => NOW, write: () => {} }),
      /E_BEARER_FILE/);
    for (const bad of [["seal"], [...args, "--extra", "1"], ["issue", ...args.slice(1)],
      args.map(a => a === "10" ? "16" : a), args.map(a => a === bearerFile ? "bearer" : a)]) {
      await assert.rejects(runPairingCli(bad, { now: () => NOW, write: () => {} }), /E_USAGE/, JSON.stringify(bad));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the gateway's Node listener serves the edge, including a browser GET with no body", async () => {
  const { edge } = setup({ record: sealed().record });
  const listener = createGatewayNodeListener(edge, { maxBodyBytes: 4096, bodyTimeoutMs: 1000, maxHeaderCount: 32 });
  const call = (method, url, headers, body) => new Promise(resolve => {
    const chunks = body ? [Buffer.from(body)] : [];
    const req = Readable.from(chunks);
    Object.assign(req, { method, url, rawHeaders: Object.entries(headers).flat() });
    const res = { writeHead(status, h) { this.status = status; this.headers = h; }, end(b) { resolve({ status: this.status, headers: this.headers, body: b }); } };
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
  const text = await readFile(new URL("../../tests/portable-connector-edge/cloudflared-config.example.yml", import.meta.url), "utf8");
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
