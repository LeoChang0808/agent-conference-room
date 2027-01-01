// The Dot seat's OAuth client on the connector edge (package J), offline, with fictional configuration only: the
// callback URL, client IDs and tenant below are made up for these tests and are not a registration. The gateway is
// the real createOfficeMcpGateway over a fake seat gate that also answers the edge's trusted inspect.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CLAUDE_HOSTED_REDIRECT_URI, createConnectorEdge, createFilePairingStore, createMemoryPairingStore, openPairing,
  sealPairing } from "../src/office-connector-edge.mjs";
import { runPairingCli } from "../src/office-connector-pairing-cli.mjs";
import { runDotPairingCli } from "../src/office-dot-pairing-cli.mjs";
import { createOfficeMcpGateway, GATEWAY_PROTOCOL_VERSIONS } from "../src/office-mcp-gateway.mjs";

const HOST = "office-test.example.invalid", ORIGIN = `https://${HOST}`;
const NOW = Date.parse("2030-01-01T00:00:00Z"), MINUTE = 60000, HOUR = 60 * MINUTE;
// Fictional: not the registered OpenAI callback, which only the client registration can give.
const DOT_REDIRECT = "https://chatgpt.com/aioffice-fictional-test-callback";
const DOT_CLIENT = "aioffice-dot-fictional", CLAUDE_CLIENT = "aioffice-duet-test";
const ROOM = Object.freeze({ tenant: "tenant-company-a", officeId: "office-test-j", roomId: "room-test-j" });
const BEARERS = Object.freeze({ dot: "aot_" + "d".repeat(43), claude: "aot_" + "c".repeat(43), grok: "aot_" + "g".repeat(43),
  operator: "aot_" + "o".repeat(43) });
const ALL = ["office.task:read", "office.task:write", "office.inbox:read", "office.inbox:ack"];
const LIMITS = { pendingTtlMs: 600000, codeTtlMs: 60000, maxPending: 4, maxAttempts: 3, requestsPerMinute: 60, maxFormBytes: 2048,
  callTimeoutMs: 2000 };
const VERIFIER = "w".repeat(20) + "-dot-verifier-" + "y".repeat(20);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const enc = text => new TextEncoder().encode(text);
const turn = () => new Promise(resolve => setImmediate(resolve));
const counter = (seed = 1) => { let n = seed; return size => Buffer.alloc(size, (n++) % 251 + 1); };

function fakeGate() {
  // The operator's own credential is not a seat: the gate does not know it.
  const creds = new Map([[BEARERS.dot, "dot"], [BEARERS.claude, "claude"], [BEARERS.grok, "grok"]]
    .map(([bearer, seat]) => [bearer, { seat, scopes: [...ALL], expiresAt: NOW + 2 * HOUR }]));
  const check = bearer => { const held = creds.get(bearer);
    if (!held) throw Object.assign(new Error("x"), { code: "E_UNAUTHENTICATED", status: 401 }); return { ...held, scopes: [...held.scopes] }; };
  const gate = { creds, calls: 0, held: [], hold: false,
    inspect: (bearer, options) => { gate.calls++;
      if (!gate.hold) return Promise.resolve().then(() => check(bearer));
      return new Promise((resolve, reject) => gate.held.push({ signal: options?.signal, release: () => Promise.resolve().then(() => check(bearer)).then(resolve, reject) })); },
    revoke: bearer => creds.delete(bearer) };
  for (const op of ["write", "readTask", "readEvent", "readInbox", "ackInbox"]) gate[op] = async bearer => { check(bearer); return {}; };
  return gate;
}

const sealDot = (extra = {}) => sealPairing({ bearer: BEARERS.dot, bearerExpiresAt: NOW + 2 * HOUR, clientId: DOT_CLIENT, ttlMs: 10 * MINUTE,
  now: () => NOW, random: counter(70), seat: "dot", ...extra });
const sealClaude = (extra = {}) => sealPairing({ bearer: BEARERS.claude, bearerExpiresAt: NOW + 2 * HOUR, clientId: CLAUDE_CLIENT,
  ttlMs: 10 * MINUTE, now: () => NOW, random: counter(30), ...extra });

function setup({ dotRecord = sealDot().record, claudeRecord, claude = false, dot = {}, room = ROOM } = {}) {
  const clock = { value: NOW, now: () => clock.value };
  const state = { kill: false };
  const gate = fakeGate();
  const logs = [];
  const gateway = createOfficeMcpGateway({ enabled: true, killSwitch: () => false, gate, allowedHost: HOST, bearerPattern: /^aot_[A-Za-z0-9_-]{43}$/,
    limits: { maxBodyBytes: 4096, requestsPerMinute: 30, failedAuthPerMinute: 5, maxSessions: 4, maxSessionsPerCredential: 2,
      maxPendingPerCredential: 3, sessionIdleMs: 600000, sessionMaxMs: 3600000, callTimeoutMs: 1000 },
    now: clock.now, sleep: () => new Promise(() => {}) });
  const dotPairings = createMemoryPairingStore(dotRecord);
  const claudePairings = createMemoryPairingStore(claudeRecord ?? null);
  const edge = createConnectorEdge({ enabled: true, killSwitch: () => state.kill, publicHost: HOST, gateway, now: clock.now,
    sleep: () => new Promise(() => {}), random: counter(), log: entry => logs.push(entry), room,
    oauth: claude ? { enabled: true, clientId: CLAUDE_CLIENT, pairings: claudePairings, inspect: gate.inspect, limits: LIMITS } : undefined,
    dotOauth: { enabled: true, clientId: DOT_CLIENT, redirectUri: DOT_REDIRECT, pairings: dotPairings, inspect: gate.inspect, limits: LIMITS,
      room: { ...ROOM }, ...dot } });
  return { edge, gate, state, clock, logs, dotPairings, claudePairings };
}

const base = extra => ({ host: HOST, "x-forwarded-proto": "https", ...extra });
const get = path => ({ method: "GET", path, headers: base() });
const form = (path, fields, extra = {}) => ({ method: "POST", path, headers: base({ "content-type": "application/x-www-form-urlencoded", ...extra }),
  body: enc(new URLSearchParams(fields).toString()) });
const query = (over = {}) => "/authorize?" + new URLSearchParams(Object.fromEntries(Object.entries({ response_type: "code", client_id: DOT_CLIENT,
  redirect_uri: DOT_REDIRECT, code_challenge: CHALLENGE, code_challenge_method: "S256", state: "st-dot", scope: ALL.join(" "),
  resource: ORIGIN + "/mcp", ...over }).filter(([, v]) => v !== null))).toString();
const mcp = bearer => ({ method: "POST", path: "/mcp", headers: base({ ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
  "content-type": "application/json", accept: "application/json, text/event-stream" }), body: enc(JSON.stringify({ jsonrpc: "2.0", id: 1,
  method: "initialize", params: { protocolVersion: GATEWAY_PROTOCOL_VERSIONS.at(-1), capabilities: {}, clientInfo: { name: "f", version: "1" } } })) });
const tokenFields = (code, extra = {}) => ({ grant_type: "authorization_code", code, redirect_uri: DOT_REDIRECT, client_id: DOT_CLIENT,
  code_verifier: VERIFIER, ...extra });
async function pageId(edge, q = query()) {
  const response = await edge.handle(get(q));
  assert.equal(response.status, 200, response.body);
  return { id: /name="request" value="([A-Za-z0-9_-]{22})"/.exec(response.body)[1], response };
}
const submit = (edge, id, code) => edge.handle(form("/authorize", { request: id, pairing_code: code }, { origin: ORIGIN }));

test("Dot client configuration: own client ID, pairing store, exact OpenAI-domain callback and the server's own room", async () => {
  const gate = fakeGate();
  const ok = { enabled: true, killSwitch: () => false, publicHost: HOST, gateway: { handle: async () => ({}) }, now: () => NOW,
    sleep: async () => {}, room: ROOM };
  const dot = { enabled: true, clientId: DOT_CLIENT, redirectUri: DOT_REDIRECT, pairings: createMemoryPairingStore(), inspect: gate.inspect,
    limits: LIMITS, room: { ...ROOM } };
  assert.doesNotThrow(() => createConnectorEdge({ ...ok, dotOauth: dot }));
  assert.doesNotThrow(() => createConnectorEdge({ ...ok, dotOauth: { ...dot, redirectUri: "https://platform.openai.com/fictional/cb" } }));
  for (const redirectUri of ["https://unrelated.example.invalid/callback", "http://chatgpt.com/cb", "https://chatgpt.com/cb?x=1",
    "https://chatgpt.com/cb#f", "https://chatgpt.com:8443/cb", "https://chatgpt.com.evil.example/cb", "https://evilchatgpt.com/cb",
    "https://user@chatgpt.com/cb", CLAUDE_HOSTED_REDIRECT_URI, "https://CHATGPT.com/cb"]) {
    assert.throws(() => createConnectorEdge({ ...ok, dotOauth: { ...dot, redirectUri } }), /Dot OAuth/, redirectUri);
  }
  for (const bad of [{ enabled: "true" }, { clientId: "x" }, { inspect: undefined }, { pairings: {} }, { room: undefined },
    { room: { ...ROOM, tenant: "tenant-company-b" } }, { room: { ...ROOM, roomId: "room-syn-j" } }, { seat: "dot" }, { tenant: ROOM.tenant },
    { limits: { ...LIMITS, maxAttempts: undefined } }]) {
    assert.throws(() => createConnectorEdge({ ...ok, dotOauth: { ...dot, ...bad } }), /Dot OAuth/, JSON.stringify(bad));
  }
  assert.throws(() => createConnectorEdge({ ...ok, room: undefined, dotOauth: dot }), /Dot OAuth/, "the server must name its room");
  assert.throws(() => createConnectorEdge({ ...ok, sleep: undefined, dotOauth: dot }), /Dot OAuth/);
  const claude = { enabled: true, clientId: CLAUDE_CLIENT, pairings: createMemoryPairingStore(), inspect: gate.inspect, limits: LIMITS };
  assert.doesNotThrow(() => createConnectorEdge({ ...ok, oauth: claude, dotOauth: dot }));
  assert.throws(() => createConnectorEdge({ ...ok, oauth: claude, dotOauth: { ...dot, clientId: CLAUDE_CLIENT } }), /client ID of its own/);
  assert.throws(() => createConnectorEdge({ ...ok, oauth: claude, dotOauth: { ...dot, pairings: claude.pairings } }), /pairing store of its own/);
  assert.throws(() => createConnectorEdge({ ...ok, oauth: claude, dotOauth: { ...dot, limits: { ...LIMITS, maxPending: 2 } } }), /same limits/);
  const shared = join(tmpdir(), "shared-pairing.json");
  assert.throws(() => createConnectorEdge({ ...ok, oauth: { ...claude, pairings: createFilePairingStore(shared) },
    dotOauth: { ...dot, pairings: createFilePairingStore(shared) } }), /pairing store of its own/);
});

test("Dot sign-in: the seat gate confirms seat dot twice, the token is the Dot bearer, and the gateway accepts it", async () => {
  const { code, record } = sealDot();
  const { edge, gate, logs, dotPairings, clock } = setup({ dotRecord: record });
  const anonymous = await edge.handle(mcp(null));
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers["www-authenticate"], `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
  const as = JSON.parse((await edge.handle(get("/.well-known/oauth-authorization-server"))).body);
  assert.equal(as.registration_endpoint, undefined);
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
  const { id, response: page } = await pageId(edge);
  assert.match(page.body, /Connect the AI Office Test Dot seat/);
  assert.match(page.body, /Seat: dot\./);
  assert.match(page.headers["content-security-policy"], /form-action 'self' https:\/\/chatgpt\.com;/);
  const before = gate.calls;
  const consent = await submit(edge, id, code);
  assert.equal(consent.status, 302, consent.body);
  const location = new URL(consent.headers.location);
  assert.equal(location.origin + location.pathname, DOT_REDIRECT);
  assert.equal(location.searchParams.get("state"), "st-dot");
  assert.equal(location.searchParams.get("iss"), ORIGIN);
  assert.equal(await dotPairings.read(), null);
  clock.value += 30000;
  const token = await edge.handle(form("/token", tokenFields(location.searchParams.get("code"))));
  assert.equal(token.status, 200, token.body);
  assert.equal(gate.calls, before + 2);
  const body = JSON.parse(token.body);
  assert.deepEqual(body, { access_token: BEARERS.dot, token_type: "Bearer", expires_in: 2 * 3600 - 30, scope: ALL.join(" ") });
  assert.equal((await edge.handle(mcp(body.access_token))).status, 200);
  assert.equal((await edge.handle(form("/token", tokenFields(location.searchParams.get("code"))))).status, 400, "single-use code");
  const text = JSON.stringify(logs);
  for (const secret of [BEARERS.dot, code, location.searchParams.get("code"), VERIFIER, "st-dot"]) assert.ok(!text.includes(secret));
});

test("a Claude, Grok, operator or revoked bearer sealed for Dot never gets a code", async () => {
  for (const [label, bearer, change] of [["claude", BEARERS.claude], ["grok", BEARERS.grok], ["operator", BEARERS.operator],
    ["revoked", BEARERS.dot, gate => gate.revoke(BEARERS.dot)], ["expiring", BEARERS.dot, gate => { gate.creds.get(BEARERS.dot).expiresAt = NOW + 59000; }],
    ["no expiry", BEARERS.dot, gate => { delete gate.creds.get(BEARERS.dot).expiresAt; }]]) {
    const { code, record } = sealDot({ bearer });
    const { edge, gate, dotPairings } = setup({ dotRecord: record });
    change?.(gate);
    const { id } = await pageId(edge);
    const response = await submit(edge, id, code);
    assert.equal(response.status, 403, label);
    assert.match(response.body, /not a valid Dot seat credential/, label);
    assert.equal(edge.stats().codes, 0, label);
    assert.equal(await dotPairings.read(), null, label + ": the pairing is spent");
  }
});

test("both clients on one edge stay apart: callbacks, pairings, records and codes never cross", async () => {
  const claudeSeal = sealClaude(), dotSeal = sealDot();
  const { edge, gate, dotPairings, claudePairings } = setup({ claude: true, claudeRecord: claudeSeal.record, dotRecord: dotSeal.record });
  // Each client only with its own callback.
  assert.equal((await edge.handle(get(query({ redirect_uri: CLAUDE_HOSTED_REDIRECT_URI })))).status, 400);
  assert.equal((await edge.handle(get(query({ client_id: CLAUDE_CLIENT })))).status, 400);
  // A request cannot pick a seat, tenant or room.
  const { id } = await pageId(edge, query() + "&seat=claude&tenant=tenant-company-b&room=room-test-x");
  // The Claude pairing code does not open the Dot pairing.
  assert.equal((await submit(edge, id, claudeSeal.code)).status, 400);
  const dotPage = await pageId(edge);
  const dotConsent = await submit(edge, dotPage.id, dotSeal.code);
  assert.equal(dotConsent.status, 302);
  assert.ok(dotConsent.headers.location.startsWith(DOT_REDIRECT + "?"), "the Dot client's own callback");
  assert.ok(await claudePairings.read(), "Claude's pairing is untouched");
  const dotCode = new URL(dotConsent.headers.location).searchParams.get("code");
  const calls = gate.calls;
  const crossed = await edge.handle(form("/token", tokenFields(dotCode, { client_id: CLAUDE_CLIENT, redirect_uri: CLAUDE_HOSTED_REDIRECT_URI })));
  assert.deepEqual([crossed.status, JSON.parse(crossed.body).error], [400, "invalid_grant"]);
  assert.equal(gate.calls, calls, "refused as another client's code, before any seat check");
  assert.equal((await edge.handle(form("/token", tokenFields(dotCode)))).status, 400, "the crossed attempt spent the code");
  // Claude's own flow is unaffected.
  const claudeQuery = query({ client_id: CLAUDE_CLIENT, redirect_uri: CLAUDE_HOSTED_REDIRECT_URI });
  const claudePage = await pageId(edge, claudeQuery);
  assert.match(claudePage.response.body, /Claude seat/);
  const claudeConsent = await submit(edge, claudePage.id, claudeSeal.code);
  assert.equal(claudeConsent.status, 302);
  assert.ok(claudeConsent.headers.location.startsWith(CLAUDE_HOSTED_REDIRECT_URI + "?"));
  const claudeToken = await edge.handle(form("/token", tokenFields(new URL(claudeConsent.headers.location).searchParams.get("code"),
    { client_id: CLAUDE_CLIENT, redirect_uri: CLAUDE_HOSTED_REDIRECT_URI })));
  assert.equal(JSON.parse(claudeToken.body).access_token, BEARERS.claude);
  assert.equal(await dotPairings.read(), null);
});

test("a Claude-sealed record in the Dot store, or a Dot record for another client, is not offered", async () => {
  for (const record of [sealClaude({ clientId: DOT_CLIENT }).record, sealDot({ clientId: "aioffice-dot-other" }).record]) {
    const { edge } = setup({ dotRecord: record });
    assert.equal((await edge.handle(get(query()))).status, 409);
  }
  // Swapped in between the page and the form: the Dot client opens only a record sealed for seat dot.
  const swapped = sealClaude({ clientId: DOT_CLIENT });
  const racing = setup();
  const { id } = await pageId(racing.edge);
  racing.dotPairings.put(swapped.record);
  const refused = await submit(racing.edge, id, swapped.code);
  assert.equal(refused.status, 400);
  assert.match(refused.body, /Pairing code refused/);
  assert.equal(racing.edge.stats().codes, 0);
  const { code, record } = sealDot();
  assert.throws(() => openPairing(record, code, { clientId: DOT_CLIENT, now: () => NOW }), /E_PAIRING/, "not as a Claude record");
  assert.equal(openPairing(record, code, { clientId: DOT_CLIENT, now: () => NOW, seat: "dot" }).bearer, BEARERS.dot);
  assert.throws(() => sealDot({ seat: "grok" }), TypeError);
});

test("concurrent consents, kill switch and revocation between consent and token", async () => {
  {
    const { code, record } = sealDot();
    const { edge } = setup({ dotRecord: record });
    const a = await pageId(edge), b = await pageId(edge), c = await pageId(edge);
    const results = await Promise.all([submit(edge, a.id, code), submit(edge, b.id, code), submit(edge, c.id, code)]);
    assert.equal(results.filter(r => r.status === 302).length, 1);
    assert.equal(edge.stats().codes, 1);
  }
  {
    const { code, record } = sealDot();
    const { edge, gate, state } = setup({ dotRecord: record });
    gate.hold = true;
    const { id } = await pageId(edge);
    const pending = submit(edge, id, code);
    while (!gate.held.length) await turn();
    state.kill = true;
    gate.held[0].release();
    assert.equal((await pending).status, 503);
    assert.equal(edge.stats().codes, 0);
  }
  {
    const { code, record } = sealDot();
    const { edge, gate } = setup({ dotRecord: record });
    const { id } = await pageId(edge);
    const consent = await submit(edge, id, code);
    gate.revoke(BEARERS.dot);
    const token = await edge.handle(form("/token", tokenFields(new URL(consent.headers.location).searchParams.get("code"))));
    assert.deepEqual([token.status, JSON.parse(token.body).error], [400, "invalid_grant"]);
    assert.ok(!token.body.includes(BEARERS.dot));
  }
});

test("operator command seals Dot pairings that only the Dot client opens; the Claude command is unchanged", async () => {
  const root = await mkdtemp(join(tmpdir(), "jdotcliA1"));
  try {
    await chmod(root, 0o700);
    const bearerFile = join(root, "bearer"), codes = join(root, "codes"), pair = join(root, "pair");
    await mkdir(pair, { mode: 0o700 });
    await mkdir(codes, { mode: 0o700 });
    await chmod(codes, 0o700);
    await writeFile(bearerFile, BEARERS.dot + "\n", { mode: 0o600 });
    const args = (out, codeOut = join(codes, "code-" + out.split("/").pop())) => ["seal", "--client-id", DOT_CLIENT, "--bearer-file", bearerFile,
      "--bearer-expires-at", "2030-01-01T02:00:00Z", "--out", out, "--code-out", codeOut, "--ttl-minutes", "10"];
    const printed = [];
    await runDotPairingCli(args(join(pair, "dot.json")), { now: () => NOW, write: text => printed.push(text) });
    assert.match(printed[0], /Dot seat only/);
    assert.doesNotMatch(printed[0], /aop_/);
    const dotCode = JSON.parse(await readFile(join(codes, "code-dot.json"), "utf8"));
    assert.equal(dotCode.seat, "dot");
    const code = dotCode.code;
    const record = JSON.parse(await readFile(join(pair, "dot.json"), "utf8"));
    assert.equal(record.seat, "dot");
    assert.equal(openPairing(record, code, { clientId: DOT_CLIENT, now: () => NOW, seat: "dot" }).bearer, BEARERS.dot);
    assert.throws(() => openPairing(record, code, { clientId: DOT_CLIENT, now: () => NOW }), /E_PAIRING/);
    const claudePrinted = [];
    await runPairingCli(args(join(pair, "claude.json")), { now: () => NOW, write: text => claudePrinted.push(text) });
    assert.match(claudePrinted[0], /Claude seat only/);
    assert.equal(JSON.parse(await readFile(join(pair, "claude.json"), "utf8")).seat, "claude");
    assert.equal(JSON.parse(await readFile(join(codes, "code-claude.json"), "utf8")).seat, "claude");
    await assert.rejects(runDotPairingCli([...args(join(pair, "x.json")), "--seat", "claude"], { now: () => NOW, write: () => {} }), /E_USAGE/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
