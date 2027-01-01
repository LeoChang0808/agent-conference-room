// N5 end to end on a local PostgreSQL (ROOM_PG_BIN, non-root), without Docker: the runtime's own core with N3's real
// triage and package M's edge link, and the connector edge process (real config) serving Dot's triage tools over
// its own Unix socket. The edge reaches core only by the edge link socket; it has no database credential. One
// fictional owner request is written by the superuser fixture (as N1's intake would have stored it). Core events
// stay off here; ops/connector-edge/triage-link.test.mjs covers events on and off in memory.
//
// Needs a second group for the edge link (the test user's supplementary group, e.g. ssl-cert for postgres); it is
// skipped without one. No TCP port, network, provider or real credential.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { appendFile, chmod, chown, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCoreSeatGateClient } from "../../cloudflare-room/src/office-core-seat-gate-client.mjs";
import { EDGE_LINK_HOST, edgeLinkIdentity, newEdgeLinkKeyText, readEdgeLinkKeyFile } from "../../cloudflare-room/src/office-edge-link-key.mjs";
import { GATEWAY_PROTOCOL_VERSIONS } from "../../cloudflare-room/src/office-mcp-gateway.mjs";
import { Pool } from "../../cloudflare-room/test/support/pg-test-client.mjs";
import { coreSocketTransport, loadEdgeConfig, startConnectorEdge } from "../connector-edge/edge.mjs";
import { CORE_ROLE, migrateRole } from "./db-roles.mjs";
import { edgeLinkPaths } from "./edge-link.mjs";
import { readConfig, readOwnerFile } from "./files.mjs";
import { layout } from "./layout.mjs";
import { runOperator } from "./operator.mjs";
import { runPostgres, startCore } from "./roles.mjs";

const trustRolesOnSocket = pgData => appendFile(join(pgData, "pg_hba.conf"), "local office_seat_test seat_core,seat_account trust\n");
const EDGE_GID = process.getgroups().find(gid => gid !== process.getgid() && gid !== 0);
const ROOM = ["--office", "office-test-n5", "--room", "room-test-n5"];
const BINDING = { tenant: "tenant-n5", officeId: "office-test-n5", roomId: "room-test-n5" };
const HOST = "office-test.example.invalid";
const REQUEST_ID = "55555555-5555-4555-8555-555555555555";
const TRIAGE_TOOLS = ["office_task_request_decide", "office_task_requests_pending"];

function mcp(socketPath, bearer, message, session) {
  const body = JSON.stringify(message);
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, method: "POST", path: "/mcp", headers: { host: HOST, "x-forwarded-proto": "https",
      authorization: `Bearer ${bearer}`, "content-type": "application/json", accept: "application/json, text/event-stream",
      "content-length": Buffer.byteLength(body), ...(session ? { "mcp-session-id": session.id, "mcp-protocol-version": session.version } : {}) } }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(body);
  });
}
async function open(socketPath, bearer) {
  const init = await mcp(socketPath, bearer, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: GATEWAY_PROTOCOL_VERSIONS.at(-1),
    capabilities: {}, clientInfo: { name: "fixture", version: "1" } } });
  assert.equal(init.status, 200);
  const session = { id: init.headers["mcp-session-id"], version: JSON.parse(init.body).result.protocolVersion };
  await mcp(socketPath, bearer, { jsonrpc: "2.0", method: "notifications/initialized" }, session);
  let next = 2;
  const rpc = async (method, params) => { const r = await mcp(socketPath, bearer, { jsonrpc: "2.0", id: next++, method, params }, session);
    return r.status === 200 ? JSON.parse(r.body) : { httpStatus: r.status }; };
  return { tools: async () => (await rpc("tools/list", {})).result.tools.map(tool => tool.name).filter(name => TRIAGE_TOOLS.includes(name)).sort(),
    call: async (name, args) => { const reply = await rpc("tools/call", { name, arguments: args });
      return reply.result ? JSON.parse(reply.result.content[0].text) : reply; } };
}

test("N5: Dot's real triage through the connector edge and core's edge link, on the real roles", { skip: !EDGE_GID && "needs a second group" }, async t => {
  const bin = process.env.ROOM_PG_BIN;
  assert.ok(bin, "ROOM_PG_BIN must name a PostgreSQL bin directory");
  assert.notEqual(process.getuid(), 0, "PostgreSQL does not run as root");
  const root = await mkdtemp(join(tmpdir(), "n5-edge-triage-pg-"));
  const paths = layout(root);
  const db = { host: paths.run, port: 5432 };
  let postgres, core, edge, superuser;
  const operator = async (...args) => {
    const out = [], err = [];
    const code = await runOperator(args, { paths, bin, Pool, db, stdout: { write: text => out.push(text) }, stderr: { write: text => err.push(text) } });
    return { code, out: out.join(""), err: err.join("") };
  };
  const sql = async (text, values) => {
    superuser ??= new Pool({ host: paths.run, port: 5432, user: "seat_test", database: "office_seat_test", max: 1 });
    const client = await superuser.connect();
    try { return await client.query(text, values); } finally { client.release(); }
  };
  t.after(async () => {
    await edge?.close().catch(() => {});
    await superuser?.end().catch(() => {});
    await core?.close().catch(() => {});
    await postgres?.stop().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  await chmod(root, 0o755);
  await mkdir(join(root, "tmp"), { mode: 0o755 });
  await chmod(join(root, "tmp"), 0o1777);
  await mkdir(paths.pgData, { recursive: true });
  await chmod(paths.pgData, 0o1777);
  assert.equal((await operator("init", ...ROOM)).code, 0);
  await trustRolesOnSocket(paths.pgData);
  const controller = new AbortController();
  const done = runPostgres({ signal: controller.signal, say: () => {}, paths, bin, Pool, listen: "" });
  for (let i = 0; i < 300; i++) {
    try { await stat(paths.ready("postgres")); break; } catch { await new Promise(r => setTimeout(r, 50)); }
  }
  postgres = { stop: async () => { controller.abort(); await done; } };
  const room = await readConfig(paths.config);

  // The operator's explicit steps, then one fictional pending owner request (as N1's intake stores it).
  for (const args of [["account", "migrate"], ["owner", "migrate"], ["owner", "bootstrap", "--account-office", "office-acct-n5",
    "--account-room", "room-acct-n5", "--title", "Fictional N5 office"], ["account", "bind", "--account-office", "office-acct-n5",
    "--account-room", "room-acct-n5"], ["account", "requests", "migrate"], ["account", "triage", "migrate"], ["kill", "off"]]) {
    const result = await operator(...args);
    assert.equal(result.code, 0, args.join(" ") + ": " + result.err);
  }
  await sql("SELECT 1");
  // The operator's "roles migrate" also rewrites pg_hba, which this socket-trust setup changed on purpose; the same
  // migrateRole runs here with core's own password file, as in owner-claim-pg.integration.mjs.
  await migrateRole({ pool: superuser, role: CORE_ROLE, password: readOwnerFile(paths.dbCoreSecret) });
  await sql(`INSERT INTO account_synthetic.account_task_requests (environment, request_id, account_office_id, office_id, room_id, account_id,
    request_key, title, description, status, created_at) VALUES ('test', $1, 'office-acct-n5', $2, $3, 'owner-local', $4, 'Fictional request',
    '', 'pending', $5)`, [REQUEST_ID, room.officeId, room.roomId, "k".repeat(32), Date.now()]);

  // Core's edge link: its own directory (core's user, the edge group, 2710) and its own key, bound to this room.
  const edgePaths = edgeLinkPaths(root);
  await mkdir(edgePaths.dir);
  await chown(edgePaths.dir, process.getuid(), EDGE_GID);
  await chmod(edgePaths.dir, 0o2710);
  const keyText = newEdgeLinkKeyText(BINDING);
  await mkdir(join(root, "secrets/edge-link"), { recursive: true, mode: 0o700 });
  await writeFile(edgePaths.key, keyText, { mode: 0o600 });
  const coreEnv = { AI_OFFICE_TASK_TRIAGE: "true", AI_OFFICE_EDGE_LINK_ENABLED: "true", AI_OFFICE_EDGE_LINK_GID: String(EDGE_GID),
    AI_OFFICE_EDGE_LINK_TENANT: BINDING.tenant, AI_OFFICE_EDGE_LINK_VOLUME: "ai-office-edge-link-n5-test-0a1b2c", AI_OFFICE_EDGE_LINK_TRIAGE: "true" };
  core = await startCore({ paths, Pool, db, env: coreEnv });
  assert.equal(core.edge.triage, true);

  // The connector edge: its own directories and its copy of the key, the Dot client, and the triage switch.
  const dirs = {};
  for (const name of ["s", "control", "key", "dotpair"]) { dirs[name] = join(root, "edge", name); await mkdir(dirs[name], { recursive: true, mode: 0o700 }); }
  await chmod(join(root, "edge"), 0o700);
  await writeFile(join(dirs.key, "key.json"), keyText, { mode: 0o600 });
  await writeFile(join(dirs.control, "run"), "");
  const edgeEnv = { CONNECTOR_EDGE_ENABLED: "true", CONNECTOR_EDGE_PUBLIC_HOST: HOST, CONNECTOR_EDGE_SOCKET: join(dirs.s, "edge.sock"),
    CONNECTOR_EDGE_CONTROL: dirs.control, CONNECTOR_EDGE_CORE_SOCKET: edgePaths.socket, CONNECTOR_EDGE_CORE_UID: String(process.getuid()),
    CONNECTOR_EDGE_CORE_GID: String(EDGE_GID), CONNECTOR_EDGE_CORE_VOLUME: coreEnv.AI_OFFICE_EDGE_LINK_VOLUME,
    CONNECTOR_EDGE_SERVICE_KEY: join(dirs.key, "key.json"), CONNECTOR_EDGE_DOT_OAUTH: "true", CONNECTOR_EDGE_DOT_CLIENT_ID: "aioffice-dot-fictional",
    CONNECTOR_EDGE_DOT_REDIRECT_URI: "https://chatgpt.com/aioffice-fictional-test-callback", CONNECTOR_EDGE_DOT_PAIRING: join(dirs.dotpair, "pairing.json"),
    CONNECTOR_EDGE_TENANT: BINDING.tenant, CONNECTOR_EDGE_OFFICE_ID: BINDING.officeId, CONNECTOR_EDGE_ROOM_ID: BINDING.roomId,
    CONNECTOR_EDGE_TASK_TRIAGE: "true" };
  edge = await startConnectorEdge(loadEdgeConfig(edgeEnv));
  const bearer = seat => /^bearer (aot_[A-Za-z0-9_-]{43})$/m.exec(seat.out)[1];
  const dotBearer = bearer(await operator("seat", "issue", "dot", "2"));
  const claudeBearer = bearer(await operator("seat", "issue", "claude", "2"));

  await t.test("Dot lists and decides through the edge; replay and conflict are core's answers", async () => {
    const dot = await open(edgeEnv.CONNECTOR_EDGE_SOCKET, dotBearer);
    assert.deepEqual(await dot.tools(), TRIAGE_TOOLS);
    const pending = await dot.call("office_task_requests_pending", {});
    assert.deepEqual(pending.requests.map(entry => [entry.requestId, entry.title]), [[REQUEST_ID, "Fictional request"]]);
    const decision = { requestId: REQUEST_ID, decision: "accept", tasks: [{ assignee: "claude", title: "Fictional linked task",
      acceptance: [{ id: "c1", check: "A fictional check", evidence: "A fictional evidence" }] }] };
    const accepted = await dot.call("office_task_request_decide", decision);
    assert.deepEqual([accepted.status, accepted.taskIds, accepted.replayed], ["accepted", [`tr-${REQUEST_ID}-1`], false]);
    assert.equal((await dot.call("office_task_request_decide", decision)).replayed, true);
    assert.equal((await dot.call("office_task_request_decide", { requestId: REQUEST_ID, decision: "decline", reason: "No" })).code, "E_DECISION_CONFLICT");
    assert.deepEqual((await dot.call("office_task_requests_pending", {})).requests, []);
    const { rows } = await sql(`SELECT decided_by, task_ids::text AS tasks FROM account_synthetic.account_task_request_decisions WHERE request_id = $1`,
      [REQUEST_ID]);
    assert.deepEqual(rows, [{ decided_by: "dot", tasks: `{tr-${REQUEST_ID}-1}` }]);
  });

  await t.test("a lead sees no tool, and core's own triage refuses a lead even on a signed edge link call", async () => {
    const claude = await open(edgeEnv.CONNECTOR_EDGE_SOCKET, claudeBearer);
    assert.deepEqual(await claude.tools(), []);
    const identity = edgeLinkIdentity(await readEdgeLinkKeyFile(join(dirs.key, "key.json")), BINDING);
    const client = createCoreSeatGateClient({ enabled: true, baseUrl: "http://" + EDGE_LINK_HOST, identity,
      limits: { timeoutMs: 4500, maxOutstanding: 4, maxResponseBytes: 65536 }, now: Date.now, random: size => randomBytes(size),
      transport: coreSocketTransport(edgePaths.socket) });
    await assert.rejects(client.triageList(claudeBearer, {}), error => error.code === "E_FORBIDDEN", "Dot only, decided by core");
  });

  await t.test("a revoked Dot credential is refused by core before the triage", async () => {
    assert.equal((await operator("seat", "revoke", "dot")).code, 0);
    const reply = await mcp(edgeEnv.CONNECTOR_EDGE_SOCKET, dotBearer, { jsonrpc: "2.0", id: 1, method: "initialize", params: {
      protocolVersion: GATEWAY_PROTOCOL_VERSIONS.at(-1), capabilities: {}, clientInfo: { name: "fixture", version: "1" } } });
    assert.equal(reply.status, 401);
  });

  await t.test("an expired Dot credential is refused by core's clock, and the edge has no other way in", async () => {
    const fresh = bearer(await operator("seat", "issue", "dot", "1"));
    assert.deepEqual(await (await open(edgeEnv.CONNECTOR_EDGE_SOCKET, fresh)).tools(), TRIAGE_TOOLS, "the new credential works now");
    await edge.close();
    await core.close();
    core = await startCore({ paths, Pool, db, env: coreEnv, now: () => Date.now() + 2 * 3600000 });
    edge = await startConnectorEdge(loadEdgeConfig(edgeEnv));
    const reply = await mcp(edgeEnv.CONNECTOR_EDGE_SOCKET, fresh, { jsonrpc: "2.0", id: 1, method: "initialize", params: {
      protocolVersion: GATEWAY_PROTOCOL_VERSIONS.at(-1), capabilities: {}, clientInfo: { name: "fixture", version: "1" } } });
    assert.equal(reply.status, 401);
  });
});
