// The Dot client's runtime settings and operator command, offline (package L). Fictional values only: the client
// ID, callback and tenant are made up for these tests; no client is registered and nothing is sent. The edge
// listens on a Unix socket in a private temporary directory; the seat gate is an in-memory fake.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { openPairing } from "../../cloudflare-room/src/office-connector-edge.mjs";
import { loadEdgeConfig, oauthSettings, startConnectorEdge } from "./edge.mjs";
import { runEdgePairing } from "./pair.mjs";

const HOST = "office-test.example.invalid";
const DOT_CLIENT = "aioffice-dot-fictional", CLAUDE_CLIENT = "aioffice-duet-test";
const DOT_REDIRECT = "https://chatgpt.com/aioffice-fictional-test-callback";
const BEARERS = Object.freeze({ dot: "aot_" + "d".repeat(43), claude: "aot_" + "c".repeat(43) });
const ALL = ["office.task:read", "office.task:write", "office.inbox:read", "office.inbox:ack"];
const VERIFIER = "z".repeat(20) + "-l-verifier-" + "q".repeat(20);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");

function fakeGate() {
  const seats = new Map([[BEARERS.dot, "dot"], [BEARERS.claude, "claude"]]);
  const check = bearer => { if (!seats.has(bearer)) throw Object.assign(new Error("x"), { code: "E_UNAUTHENTICATED", status: 401 });
    return { seat: seats.get(bearer), scopes: [...ALL], expiresAt: Date.now() + 3600000 }; };
  const gate = { inspect: async bearer => check(bearer) };
  for (const op of ["write", "readTask", "readEvent", "readInbox", "ackInbox"]) gate[op] = async bearer => { check(bearer); return {}; };
  return gate;
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "ldotA1"));
  await chmod(root, 0o700);
  const dirs = {};
  for (const name of ["s", "control", "key", "dotpair", "claudepair"]) { dirs[name] = join(root, name); await mkdir(dirs[name], { mode: 0o700 }); }
  const env = { CONNECTOR_EDGE_ENABLED: "true", CONNECTOR_EDGE_PUBLIC_HOST: HOST, CONNECTOR_EDGE_SOCKET: join(dirs.s, "edge.sock"),
    CONNECTOR_EDGE_CONTROL: dirs.control, CONNECTOR_EDGE_CORE_URL: "http://runtime:8788", CONNECTOR_EDGE_SERVICE_KEY: join(dirs.key, "service.json"),
    CONNECTOR_EDGE_DOT_OAUTH: "true", CONNECTOR_EDGE_DOT_CLIENT_ID: DOT_CLIENT, CONNECTOR_EDGE_DOT_REDIRECT_URI: DOT_REDIRECT,
    CONNECTOR_EDGE_DOT_PAIRING: join(dirs.dotpair, "pairing.json"), CONNECTOR_EDGE_TENANT: "tenant-company-a",
    CONNECTOR_EDGE_OFFICE_ID: "office-test-company-a", CONNECTOR_EDGE_ROOM_ID: "room-test-company-a" };
  const bearerFile = join(root, "bearer");
  await writeFile(bearerFile, BEARERS.dot + "\n", { mode: 0o600 });
  return { root, dirs, env, bearerFile, cleanup: () => rm(root, { recursive: true, force: true }) };
}

function call(socketPath, { method = "GET", path, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method, path, headers: { host: HOST, "x-forwarded-proto": "https",
      ...(body ? { "content-length": Buffer.byteLength(body) } : {}), ...headers } }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

test("Dot settings: off unless the flag is exactly true, every value exact, nothing shared", async () => {
  const { env, dirs, cleanup } = await fixture();
  try {
    const config = loadEdgeConfig(env);
    assert.deepEqual(config.dot, { clientId: DOT_CLIENT, redirectUri: DOT_REDIRECT, pairingPath: env.CONNECTOR_EDGE_DOT_PAIRING,
      room: { tenant: "tenant-company-a", officeId: "office-test-company-a", roomId: "room-test-company-a" } });
    const { CONNECTOR_EDGE_DOT_OAUTH: _flag, ...withoutFlag } = env;
    assert.throws(() => loadEdgeConfig(withoutFlag), { reason: "dot_oauth" }, "Dot values without the flag are refused");
    const off = Object.fromEntries(Object.entries(withoutFlag).filter(([name]) => !/DOT_|TENANT|OFFICE_ID|ROOM_ID/.test(name)));
    assert.equal(loadEdgeConfig(off).dot, null);
    for (const [change, reason] of [[{ CONNECTOR_EDGE_DOT_OAUTH: "1" }, "dot_oauth"], [{ CONNECTOR_EDGE_DOT_CLIENT_ID: "x" }, "dot_oauth"],
      [{ CONNECTOR_EDGE_DOT_PAIRING: "pairing.json" }, "dot_oauth"],
      [{ CONNECTOR_EDGE_DOT_REDIRECT_URI: "https://unrelated.example.invalid/callback" }, "dot_redirect"],
      [{ CONNECTOR_EDGE_DOT_REDIRECT_URI: "http://chatgpt.com/cb" }, "dot_redirect"],
      [{ CONNECTOR_EDGE_DOT_REDIRECT_URI: DOT_REDIRECT + "?x=1" }, "dot_redirect"],
      [{ CONNECTOR_EDGE_DOT_REDIRECT_URI: "https://chatgpt.com.evil.example/cb" }, "dot_redirect"],
      [{ CONNECTOR_EDGE_DOT_REDIRECT_URI: "https://evilchatgpt.com/cb" }, "dot_redirect"],
      [{ CONNECTOR_EDGE_DOT_REDIRECT_URI: "https://claude.ai/api/mcp/auth_callback" }, "dot_redirect"],
      [{ CONNECTOR_EDGE_DOT_REDIRECT_URI: undefined }, "dot_redirect"],
      [{ CONNECTOR_EDGE_TENANT: undefined }, "dot_room"], [{ CONNECTOR_EDGE_ROOM_ID: "room-syn-a" }, "dot_room"],
      [{ CONNECTOR_EDGE_OFFICE_ID: "office-company-a" }, "dot_room"],
      [{ CONNECTOR_EDGE_DOT_PAIRING: join(dirs.s, "pairing.json") }, "pairing_dir_shared"],
      [{ CONNECTOR_EDGE_DOT_PAIRING: join(dirs.control, "pairing.json") }, "pairing_dir_shared"],
      [{ CONNECTOR_EDGE_DOT_PAIRING: join(dirs.key, "pairing.json") }, "pairing_dir_shared"],
      [{ CONNECTOR_EDGE_DUET_OAUTH: "true", CONNECTOR_EDGE_CLIENT_ID: DOT_CLIENT, CONNECTOR_EDGE_PAIRING: join(dirs.claudepair, "p.json") }, "dot_client_shared"],
      [{ CONNECTOR_EDGE_DUET_OAUTH: "true", CONNECTOR_EDGE_CLIENT_ID: CLAUDE_CLIENT, CONNECTOR_EDGE_PAIRING: join(dirs.dotpair, "claude.json") }, "dot_pairing_shared"],
      [{ CONNECTOR_EDGE_DOT_SECRET: "x" }, "unknown:CONNECTOR_EDGE_DOT_SECRET"]]) {
      const changed = { ...env, ...change };
      for (const [name, value] of Object.entries(change)) if (value === undefined) delete changed[name];
      assert.throws(() => loadEdgeConfig(changed), { reason }, JSON.stringify(change));
    }
    const both = loadEdgeConfig({ ...env, CONNECTOR_EDGE_DUET_OAUTH: "true", CONNECTOR_EDGE_CLIENT_ID: CLAUDE_CLIENT,
      CONNECTOR_EDGE_PAIRING: join(dirs.claudepair, "pairing.json") });
    assert.equal(both.oauth.clientId, CLAUDE_CLIENT);
    assert.equal(both.dot.clientId, DOT_CLIENT);
    const example = Object.fromEntries((await readFile(fileURLToPath(new URL("./dot-oauth.env.example", import.meta.url)), "utf8"))
      .split("\n").filter(line => /^[A-Z_]+=/.test(line)).map(line => line.split(/=(.*)/s).slice(0, 2)));
    assert.equal(example.CONNECTOR_EDGE_ENABLED, "false");
    assert.deepEqual(loadEdgeConfig(example), { enabled: false });
    assert.equal(oauthSettings(example).dot.redirectUri, DOT_REDIRECT, "the example is well formed and fictional");
  } finally {
    await cleanup();
  }
});

test("start refuses a Dot pairing directory that is missing or shared with others", async () => {
  const { env, dirs, cleanup } = await fixture();
  try {
    await chmod(dirs.dotpair, 0o750);
    await assert.rejects(startConnectorEdge(loadEdgeConfig(env), { gate: fakeGate() }), { reason: "pairing_dir" });
    await rm(dirs.dotpair, { recursive: true });
    await assert.rejects(startConnectorEdge(loadEdgeConfig(env), { gate: fakeGate() }), { reason: "pairing_dir" });
    assert.equal(await stat(env.CONNECTOR_EDGE_SOCKET).catch(() => null), null, "nothing listened");
  } finally {
    await cleanup();
  }
});

test("operator command writes the configured Dot pairing only, for the configured client", async () => {
  const { env, bearerFile, cleanup } = await fixture();
  try {
    const printed = [];
    const args = ["dot", "--bearer-file", bearerFile, "--bearer-expires-at", "2031-01-01T00:00:00Z", "--ttl-minutes", "10"];
    await runEdgePairing(args, { env, write: text => printed.push(text) });
    assert.equal(printed.length, 1);
    assert.match(printed[0], /Dot seat only/);
    const code = /(aop_[A-Za-z0-9_-]{22})/.exec(printed[0])[1];
    const info = await stat(env.CONNECTOR_EDGE_DOT_PAIRING);
    assert.equal(info.mode & 0o777, 0o600);
    const record = JSON.parse(await readFile(env.CONNECTOR_EDGE_DOT_PAIRING, "utf8"));
    assert.deepEqual([record.seat, record.clientId], ["dot", DOT_CLIENT]);
    assert.ok(!JSON.stringify(record).includes(BEARERS.dot));
    assert.equal(openPairing(record, code, { clientId: DOT_CLIENT, now: Date.now, seat: "dot" }).bearer, BEARERS.dot);
    await assert.rejects(runEdgePairing(args, { env, write: () => {} }), { code: "EEXIST" }, "never overwrites");
    for (const extra of [["--client-id", "other-client-xx"], ["--out", "/tmp/elsewhere.json"]]) {
      await assert.rejects(runEdgePairing([...args, ...extra], { env, write: () => {} }), { reason: "fixed_by_settings" });
    }
    await assert.rejects(runEdgePairing(["claude", ...args.slice(1)], { env, write: () => {} }), { reason: "duet_oauth_off" });
    await assert.rejects(runEdgePairing(["grok", ...args.slice(1)], { env, write: () => {} }), { reason: "seat" });
    const { CONNECTOR_EDGE_DOT_OAUTH: _flag, CONNECTOR_EDGE_DOT_CLIENT_ID: _a, CONNECTOR_EDGE_DOT_REDIRECT_URI: _b, CONNECTOR_EDGE_DOT_PAIRING: _c,
      CONNECTOR_EDGE_TENANT: _d, CONNECTOR_EDGE_OFFICE_ID: _e, CONNECTOR_EDGE_ROOM_ID: _f, ...off } = env;
    await assert.rejects(runEdgePairing(args, { env: off, write: () => {} }), { reason: "dot_oauth_off" });
  } finally {
    await cleanup();
  }
});

test("end to end over the socket: Dot consent and token with the configured client and callback; request room ignored", async () => {
  const { env, dirs, bearerFile, cleanup } = await fixture();
  let running;
  try {
    const claudeBearer = join(dirs.claudepair, "..", "claude-bearer");
    await writeFile(claudeBearer, BEARERS.claude + "\n", { mode: 0o600 });
    const full = { ...env, CONNECTOR_EDGE_DUET_OAUTH: "true", CONNECTOR_EDGE_CLIENT_ID: CLAUDE_CLIENT,
      CONNECTOR_EDGE_PAIRING: join(dirs.claudepair, "pairing.json") };
    const codes = {};
    for (const [seat, file] of [["dot", bearerFile], ["claude", claudeBearer]]) {
      const printed = [];
      await runEdgePairing([seat, "--bearer-file", file, "--bearer-expires-at", "2031-01-01T00:00:00Z"], { env: full, write: t => printed.push(t) });
      codes[seat] = /(aop_[A-Za-z0-9_-]{22})/.exec(printed[0])[1];
    }
    await writeFile(join(dirs.control, "run"), "");
    running = await startConnectorEdge(loadEdgeConfig(full), { gate: fakeGate() });
    const socket = env.CONNECTOR_EDGE_SOCKET;
    const query = new URLSearchParams({ response_type: "code", client_id: DOT_CLIENT, redirect_uri: DOT_REDIRECT, code_challenge: CHALLENGE,
      code_challenge_method: "S256", state: "st-l", tenant: "tenant-company-b", room: "room-test-other", seat: "claude" });
    const page = await call(socket, { path: "/authorize?" + query });
    assert.equal(page.status, 200, page.body);
    assert.match(page.body, /Dot seat/);
    const id = /name="request" value="([A-Za-z0-9_-]{22})"/.exec(page.body)[1];
    const consent = await call(socket, { method: "POST", path: "/authorize", body: new URLSearchParams({ request: id, pairing_code: codes.dot }).toString(),
      headers: { origin: `https://${HOST}`, "content-type": "application/x-www-form-urlencoded" } });
    assert.equal(consent.status, 302, consent.body);
    const location = new URL(consent.headers.location);
    assert.equal(location.origin + location.pathname, DOT_REDIRECT);
    const token = await call(socket, { method: "POST", path: "/token", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: location.searchParams.get("code"), redirect_uri: DOT_REDIRECT,
        client_id: DOT_CLIENT, code_verifier: VERIFIER }).toString() });
    assert.equal(token.status, 200, token.body);
    assert.equal(JSON.parse(token.body).access_token, BEARERS.dot);
    assert.equal(await stat(env.CONNECTOR_EDGE_DOT_PAIRING).catch(() => null), null, "the Dot pairing file was consumed");
    assert.ok(await stat(full.CONNECTOR_EDGE_PAIRING), "Claude's pairing file is untouched");
    const wrong = await call(socket, { path: "/authorize?" + new URLSearchParams({ response_type: "code", client_id: DOT_CLIENT,
      redirect_uri: "https://claude.ai/api/mcp/auth_callback", code_challenge: CHALLENGE, code_challenge_method: "S256", state: "s" }) });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.headers.location, undefined);
  } finally {
    await running?.close();
    await cleanup();
  }
});

test("the compose file keeps the Dot client off", async () => {
  const compose = JSON.parse(await readFile(fileURLToPath(new URL("./compose.connector-edge.json", import.meta.url)), "utf8"));
  const names = Object.keys(compose.services["connector-edge"].environment);
  assert.ok(!names.some(name => /DOT_|TENANT|OFFICE_ID|ROOM_ID|DUET/.test(name)), names.join());
  assert.equal(compose.services["connector-edge"].environment.CONNECTOR_EDGE_ENABLED, "false");
});
