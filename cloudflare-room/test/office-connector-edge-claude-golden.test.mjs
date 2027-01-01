// Claude Duet's OAuth front must answer byte for byte as it did before the Dot client was added. This runs one
// fixed, deterministic Claude-only script (fake clock, counter randomness, fake seat gate, memory pairing store)
// and compares the SHA-256 of every response (status, headers, body) and every log entry with the value recorded
// from the package C module at 5c2578e, before the Dot change. The one intentional later consent form header
// change is asserted explicitly and normalized only in that response before comparison.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { CLAUDE_HOSTED_REDIRECT_URI, createConnectorEdge, createMemoryPairingStore, sealPairing } from "../src/office-connector-edge.mjs";
import { createOfficeMcpGateway, GATEWAY_PROTOCOL_VERSIONS } from "../src/office-mcp-gateway.mjs";

export const CLAUDE_GOLDEN_SHA256 = "6c34108b2673cd72624333b7a949b55d2cbc4e95bf996b072ffe9047e10432bf";
const HOST = "office-test.example.invalid", ORIGIN = `https://${HOST}`, NOW = Date.parse("2030-01-01T00:00:00Z");
const CLIENT = "aioffice-duet-test";
const BEARERS = { claude: "aot_" + "c".repeat(43), dot: "aot_" + "d".repeat(43), grok: "aot_" + "g".repeat(43) };
const ALL = ["office.task:read", "office.task:write", "office.inbox:read", "office.inbox:ack"];
const LIMITS = { pendingTtlMs: 600000, codeTtlMs: 60000, maxPending: 4, maxAttempts: 3, requestsPerMinute: 60, maxFormBytes: 2048, callTimeoutMs: 2000 };
const VERIFIER = "v".repeat(20) + "-verifier-" + "x".repeat(20);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const counter = (seed = 1) => { let n = seed; return size => Buffer.alloc(size, (n++) % 251 + 1); };
const enc = text => new TextEncoder().encode(text);

export async function claudeScript(modules = { createConnectorEdge, createMemoryPairingStore, sealPairing }) {
  const clock = { value: NOW, now: () => clock.value };
  const creds = new Map([[BEARERS.claude, "claude"], [BEARERS.dot, "dot"], [BEARERS.grok, "grok"]]);
  const check = bearer => { if (!creds.has(bearer)) throw Object.assign(new Error("x"), { code: "E_UNAUTHENTICATED", status: 401 });
    return { seat: creds.get(bearer), scopes: [...ALL], expiresAt: NOW + 7200000 }; };
  const gate = { inspect: async bearer => check(bearer) };
  for (const op of ["write", "readTask", "readEvent", "readInbox", "ackInbox"]) gate[op] = async bearer => { check(bearer); return {}; };
  const gateway = createOfficeMcpGateway({ enabled: true, killSwitch: () => false, gate, allowedHost: HOST, bearerPattern: /^aot_[A-Za-z0-9_-]{43}$/,
    limits: { maxBodyBytes: 4096, requestsPerMinute: 30, failedAuthPerMinute: 5, maxSessions: 4, maxSessionsPerCredential: 2,
      maxPendingPerCredential: 3, sessionIdleMs: 600000, sessionMaxMs: 3600000, callTimeoutMs: 1000 },
    now: clock.now, sleep: () => new Promise(() => {}), random: counter(200) });
  const { code, record } = modules.sealPairing({ bearer: BEARERS.claude, bearerExpiresAt: NOW + 7200000, clientId: CLIENT, ttlMs: 600000,
    now: () => NOW, random: counter(90) });
  const wrongSeat = modules.sealPairing({ bearer: BEARERS.dot, bearerExpiresAt: NOW + 7200000, clientId: CLIENT, ttlMs: 600000,
    now: () => NOW, random: counter(120) });
  const pairings = modules.createMemoryPairingStore(record);
  const logs = [];
  const edge = modules.createConnectorEdge({ enabled: true, killSwitch: () => false, publicHost: HOST, gateway, now: clock.now,
    sleep: () => new Promise(() => {}), random: counter(), log: entry => logs.push(entry),
    oauth: { enabled: true, clientId: CLIENT, pairings, inspect: gate.inspect, limits: LIMITS } });
  const base = extra => ({ host: HOST, "x-forwarded-proto": "https", ...extra });
  const get = path => ({ method: "GET", path, headers: base() });
  const form = (path, fields, extra = {}) => ({ method: "POST", path, headers: base({ "content-type": "application/x-www-form-urlencoded", ...extra }),
    body: enc(new URLSearchParams(fields).toString()) });
  const query = (over = {}) => "/authorize?" + new URLSearchParams(Object.fromEntries(Object.entries({ response_type: "code", client_id: CLIENT,
    redirect_uri: CLAUDE_HOSTED_REDIRECT_URI, code_challenge: CHALLENGE, code_challenge_method: "S256", state: "st-golden",
    scope: ALL.join(" "), resource: ORIGIN + "/mcp", ...over }).filter(([, v]) => v !== null))).toString();
  const mcp = bearer => ({ method: "POST", path: "/mcp", headers: base({ ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    "content-type": "application/json", accept: "application/json, text/event-stream" }), body: enc(JSON.stringify({ jsonrpc: "2.0", id: 1,
    method: "initialize", params: { protocolVersion: GATEWAY_PROTOCOL_VERSIONS.at(-1), capabilities: {}, clientInfo: { name: "g", version: "1" } } })) });
  const out = [];
  const record_ = response => { out.push({ status: response.status, headers: response.headers, body: response.body ?? null }); return response; };
  const pageId = async () => /name="request" value="([A-Za-z0-9_-]{22})"/.exec(record_(await edge.handle(get(query()))).body)?.[1];
  record_(await edge.handle(get("/.well-known/oauth-protected-resource/mcp")));
  record_(await edge.handle(get("/.well-known/oauth-authorization-server")));
  record_(await edge.handle(mcp(null)));
  record_(await edge.handle(get(query({ client_id: "someone-else" }))));
  record_(await edge.handle(get(query({ redirect_uri: "https://unrelated.example.invalid/callback" }))));
  record_(await edge.handle(get(query({ scope: "office.task:read" }))));
  const first = await pageId();
  record_(await edge.handle(form("/authorize", { request: first, pairing_code: code }, { origin: "https://claude.ai" })));
  const second = await pageId();
  record_(await edge.handle(form("/authorize", { request: second, pairing_code: "aop_" + "A".repeat(22) }, { origin: ORIGIN })));
  const third = await pageId();
  const consent = record_(await edge.handle(form("/authorize", { request: third, pairing_code: code }, { origin: ORIGIN, "sec-fetch-site": "same-origin" })));
  const authCode = new URL(consent.headers.location).searchParams.get("code");
  clock.value += 5000;
  record_(await edge.handle(form("/token", { grant_type: "refresh_token", code: authCode, client_id: CLIENT })));
  record_(await edge.handle(form("/token", { grant_type: "authorization_code", code: authCode, redirect_uri: CLAUDE_HOSTED_REDIRECT_URI,
    client_id: CLIENT, code_verifier: VERIFIER })));
  const token = record_(await edge.handle(form("/token", { grant_type: "authorization_code", code: authCode, redirect_uri: CLAUDE_HOSTED_REDIRECT_URI,
    client_id: CLIENT, code_verifier: VERIFIER })));
  record_(await edge.handle(mcp(BEARERS.claude)));
  record_(await edge.handle(get(query())));
  pairings.put(wrongSeat.record);
  const fourth = await pageId();
  record_(await edge.handle(form("/authorize", { request: fourth, pairing_code: wrongSeat.code }, { origin: ORIGIN })));
  record_(await edge.handle(get("/.well-known/openid-configuration")));
  record_(await edge.handle({ ...get("/token"), method: "GET" }));
  return { responses: out, logs, tokenStatus: token.status };
}

export const digestOf = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

test("Claude's OAuth front is unchanged apart from the deliberate same-origin form referrer policy", async () => {
  const result = await claudeScript();
  // Preserve the historical baseline, normalizing only the four successful consent
  // pages whose policy must change for the real browser Origin to survive.
  const forms = result.responses.filter(r => r.status === 200 && r.body?.includes('<form method="post" action="/authorize">'));
  assert.equal(forms.length, 4);
  for (const r of forms) {
    assert.equal(r.headers["referrer-policy"], "same-origin");
    assert.equal(r.body.match(/<meta name="referrer" content="([^"]+)">/g)?.length, 1);
    assert.ok(r.body.includes('<meta name="referrer" content="same-origin">'));
    r.headers = { ...r.headers, "referrer-policy": "no-referrer" };
    r.body = r.body.replace('<meta name="referrer" content="same-origin">', '<meta name="referrer" content="no-referrer">');
  }
  assert.equal(digestOf(result), CLAUDE_GOLDEN_SHA256);
});
