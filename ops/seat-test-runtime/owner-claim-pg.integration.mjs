// Package H, the owner's local claim through the operational Test runtime, on a local
// PostgreSQL (ROOM_PG_BIN, non-root), without Docker. One combined run: the runtime's
// own init, core and gateway make a real seat task; the operator's explicit owner
// steps (migrate, bootstrap, claim issue to a file only, session revoke) and the
// Account service's default-off claim route, on the real seat_account pool, give the
// owner a session: login (claim, then the board), refresh, logout, revoke, and F's
// guard triggers refusing every other write by seat_account. No sign-in provider,
// real account, secret, host port or network is involved. The minimal PG client
// (socket trust) stands in for node-postgres, as in account-pg.integration.mjs.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, stat, unlink } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GATEWAY, layout } from "./layout.mjs";
import { runOperator } from "./operator.mjs";
import { buildGateway, runPostgres, startCore } from "./roles.mjs";
import { probe } from "./probe.mjs";
import { startAccount } from "./account.mjs";
import { readConfig, readOwnerFile } from "./files.mjs";
import { CORE_ROLE, migrateRole } from "./db-roles.mjs";
import { Pool } from "../../cloudflare-room/test/support/pg-test-client.mjs";
// Test only: the minimal client has no SCRAM, so the two roles get socket trust here (ACCOUNT-DB-ROLES.md).
const trustRolesOnSocket = pgData => appendFile(join(pgData, "pg_hba.conf"), "local office_seat_test seat_core,seat_account trust\n");

const ROOM = ["--office", "office-test-own", "--room", "room-test-own"];
const OFFICE = "office-acct-own", WORKSPACE_ROOM = "room-acct-own";
const FETCH = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" };
const sha = value => createHash("sha256").update(value).digest("hex");
const SIGNATURE = "account_synthetic.consume_owner_claim(text, text, text, text, text)";

function call(origin, path, { method = "GET", headers = {}, body } = {}) {
  const { hostname, port } = new URL(origin);
  return new Promise((resolve, reject) => {
    const req = request({ hostname, port, path, method, headers, agent: false }, res => {
      let text = "";
      res.setEncoding("utf8").on("data", chunk => { text += chunk; }).on("end", () => resolve({ status: res.statusCode, text,
        cookies: res.headers["set-cookie"] ?? [],
        body: res.headers["content-type"]?.startsWith("application/json") ? JSON.parse(text) : null }));
    });
    req.on("error", reject);
    req.setTimeout(8000, () => req.destroy(new Error("Client deadline")));
    req.end(body);
  });
}

test("operational runtime: the owner's local claim, login, refresh, logout and revoke on the real seat_account pool", async t => {
  const bin = process.env.ROOM_PG_BIN;
  assert.ok(bin, "ROOM_PG_BIN must name a PostgreSQL bin directory");
  const root = await mkdtemp(join(tmpdir(), "seat-owner-"));
  const paths = layout(root);
  const db = { host: paths.run, port: 5432 };
  const ON = { AI_OFFICE_ACCOUNT_ENABLED: "true", AI_OFFICE_ACCOUNT_CLAIM: "true" };
  const printed = [];
  let postgres, core, account, superuser, asAccount;
  const operator = async (...args) => {
    const out = [], err = [];
    const code = await runOperator(args, { paths, bin, Pool, db, stdout: { write: text => out.push(text) },
      stderr: { write: text => err.push(text) } });
    printed.push(...out, ...err);
    return { code, out: out.join(""), err: err.join("") };
  };
  const open = user => new Pool({ host: paths.run, port: 5432, user, database: "office_seat_test", max: 1 });
  const query = async (pool, text, values) => {
    const client = await pool.connect();
    try { return await client.query(text, values); } finally { client.release(); }
  };
  const sql = (text, values) => query(superuser ??= open("seat_test"), text, values);
  const refused = (text, values) => query(asAccount ??= open("seat_account"), text, values).then(() => "ok", error => error.code);
  t.after(async () => {
    await superuser?.end().catch(() => {});
    await asAccount?.end().catch(() => {});
    await account?.close().catch(() => {});
    await core?.close().catch(() => {});
    await postgres?.stop().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  await mkdir(join(root, "tmp"), { mode: 0o755 });
  await chmod(join(root, "tmp"), 0o1777);
  await mkdir(paths.pgData, { recursive: true });
  await chmod(paths.pgData, 0o1777);
  // The owner-claim service's own /claims volume: the image's 999-owned 0700 mount point.
  await mkdir(paths.claims, { mode: 0o700 });
  assert.equal((await operator("init", ...ROOM)).code, 0);
  await trustRolesOnSocket(paths.pgData);
  const controller = new AbortController();
  const done = runPostgres({ signal: controller.signal, say: () => {}, paths, bin, Pool, listen: "" });
  for (let i = 0; i < 300; i++) {
    try { await stat(paths.ready("postgres")); break; } catch { await new Promise(r => setTimeout(r, 50)); }
  }
  postgres = { stop: async () => { controller.abort(); await done; } };
  core = await startCore({ paths, Pool, db });
  const room = await readConfig(paths.config);
  const codes = [];
  const issue = async hours => {
    const result = await operator("owner", "claim", "issue", String(hours));
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /^claim for office-acct-own written once to \S+\/claims\/claim \(0600\); expires \S+; session \d h once claimed;/);
    assert.equal((await stat(paths.claim)).mode & 0o777, 0o600);
    const code = (await readFile(paths.claim, "utf8")).trim();
    assert.match(code, /^[A-Za-z0-9_-]{43}$/);
    // In the image the file goes away with its container; here the test takes it out itself.
    await unlink(paths.claim);
    codes.push(code);
    return code;
  };

  await t.test("the operator's explicit owner steps: one owner, one bound office, a claim code only in its file", async () => {
    assert.equal((await operator("account", "migrate")).code, 0);
    assert.deepEqual(await operator("owner", "migrate"), { code: 0, out: "owner claim table created\n", err: "" });
    assert.deepEqual(await operator("owner", "migrate"), { code: 0, out: "owner claim table present\n", err: "" });
    assert.deepEqual(await operator("owner", "claim", "issue", "2"), { code: 1, out: "", err: "refused E_NOT_BOUND\n" });
    assert.deepEqual(await operator("owner", "bootstrap", "--account-office", OFFICE, "--account-room", WORKSPACE_ROOM, "--title", "Leo's office"),
      { code: 0, out: `owner bootstrapped for ${OFFICE}; no sign-in identity, session or grant created\n`, err: "" });
    assert.deepEqual(await operator("owner", "bootstrap", "--account-office", "office-acct-two", "--account-room", "room-acct-two", "--title", "Second"),
      { code: 1, out: "", err: "refused E_ALREADY_BOOTSTRAPPED\n" });
    assert.equal((await operator("account", "bind", "--account-office", OFFICE, "--account-room", WORKSPACE_ROOM)).code, 0);
    assert.deepEqual(await operator("account", "roles"),
      { code: 0, out: `account role created; functions ${SIGNATURE.replaceAll(", ", ",")}; password file written once, not shown\n`, err: "" });
    for (const bad of [["owner", "claim", "issue", "9"], ["owner", "claim", "issue", "2", "--out", "/tmp/x"], ["owner", "grant"]]) {
      assert.equal((await operator(...bad)).code, 2, JSON.stringify(bad));
    }
    const { rows } = await sql("SELECT count(*)::text AS n FROM account_synthetic.account_sessions");
    assert.equal(rows[0].n, "0", "Nothing so far creates a session");
  });

  await t.test("the claim route is off unless asked for, and refused on a tampered consume function", async () => {
    account = await startAccount({ paths, room, Pool, db, env: { AI_OFFICE_ACCOUNT_ENABLED: "true" }, listenPort: 0 });
    assert.equal(account.claimRoute, false);
    const origin = account.origin;
    assert.equal((await call(origin, "/auth/local-claim", { method: "POST", headers: { origin, ...FETCH, "x-account-claim": "1" } })).status, 404);
    await account.close();
    account = null;
    for (const value of ["TRUE", "1", "yes"]) {
      const off = await startAccount({ paths, room, Pool, db, env: { AI_OFFICE_ACCOUNT_ENABLED: "true", AI_OFFICE_ACCOUNT_CLAIM: value }, listenPort: 0 });
      assert.equal(off.claimRoute, false, value);
      await off.close();
    }
    await sql(`ALTER FUNCTION ${SIGNATURE} SET search_path = public, pg_temp`);
    const tampered = await startAccount({ paths, room, Pool, db, env: ON, listenPort: 0 }).catch(error => error);
    await tampered.close?.();
    assert.equal(tampered.code, "E_CLAIM_UNAVAILABLE");
    await sql(`ALTER FUNCTION ${SIGNATURE} SET search_path = pg_catalog, pg_temp`);
  });

  await t.test("login, refresh, logout and revoke through the runtime's own service on seat_account", async () => {
    // A real seat task through the runtime's gateway handler and core socket.
    assert.equal((await operator("kill", "off")).code, 0);
    const bearers = {};
    for (const seat of ["dot", "claude", "grok"]) bearers[seat] = /^bearer (aot_[A-Za-z0-9_-]{43})$/m.exec((await operator("seat", "issue", seat, "2")).out)[1];
    const gateway = buildGateway({ paths, enabled: true });
    const sender = async ({ headers, body }) => {
      const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
      const r = await gateway.handle({ method: "POST", path: "/mcp", headers: { host: `${GATEWAY.alias}:${GATEWAY.port}`, ...lower },
        body: Buffer.from(body) });
      return { status: r.status, headers: r.headers, text: r.body ?? "" };
    };
    await probe("flow", "task-owner", bearers, sender);

    account = await startAccount({ paths, room, Pool, db, env: ON, listenPort: 0 });
    assert.equal(account.claimRoute, true);
    const origin = account.origin;
    const claim = code => {
      const body = JSON.stringify({ code });
      return call(origin, "/auth/local-claim", { method: "POST", body, headers: { origin, ...FETCH, "x-account-claim": "1",
        "content-type": "application/json", "content-length": Buffer.byteLength(body) } });
    };
    const cookie = (token, csrf) => `__Host-office-account-test=${token}` + (csrf ? `; __Host-office-csrf-test=${csrf}` : "");
    const board = token => call(origin, "/test-seat/board", { headers: { ...FETCH, cookie: cookie(token) } });
    const workspace = token => call(origin, "/api/workspace", { headers: { ...FETCH, cookie: cookie(token) } });

    // Login: a code from the operator's file becomes a session once; the cookie reads the board.
    const code = await issue(2);
    assert.equal((await operator("owner", "claim", "issue", "2")).code, 0, "A new code retires the one before it");
    const newest = (await readFile(paths.claim, "utf8")).trim();
    await unlink(paths.claim);
    codes.push(newest);
    assert.equal((await claim(code)).status, 401, "Only the newest code can be claimed");
    const claimed = await claim(newest);
    assert.equal(claimed.status, 204);
    const token = /^__Host-office-account-test=([A-Za-z0-9_-]{43});/.exec(claimed.cookies[0])[1];
    const csrf = /^__Host-office-csrf-test=([A-Za-z0-9_-]{43});/.exec(claimed.cookies[1])[1];
    assert.match(claimed.cookies[0], /Max-Age=7200; Secure; HttpOnly/);
    assert.equal((await claim(newest)).status, 401, "The same code never works twice");
    const read = await board(token);
    assert.equal(read.status, 200);
    assert.ok(read.body.board.tasks.some(task => task.taskId === "task-owner"), JSON.stringify(read.body.board.tasks.map(task => task.taskId)));
    const text = JSON.stringify(read.body);
    for (const secret of [...Object.values(bearers), token, csrf]) assert.ok(!text.includes(secret));

    // Refresh: seat_account's own store extends the idle deadline, never past the session's end.
    // (An idle deadline a minute away, set by the superuser fixture, so the 30-minute refresh has room to extend it.)
    await sql(`UPDATE account_synthetic.account_sessions SET idle_expires_at = (extract(epoch FROM pg_catalog.clock_timestamp()) * 1000)::bigint + 60000
      WHERE token_hash = $1`, [sha(token)]);
    const before = (await sql("SELECT idle_expires_at::text AS idle, expires_at::text AS end FROM account_synthetic.account_sessions WHERE token_hash = $1",
      [sha(token)])).rows[0];
    const refreshed = await workspace(token);
    assert.equal(refreshed.status, 200);
    assert.deepEqual([refreshed.body.officeId, refreshed.body.roomId, refreshed.body.title], [OFFICE, WORKSPACE_ROOM, "Leo's office"]);
    const after = (await sql("SELECT idle_expires_at::text AS idle FROM account_synthetic.account_sessions WHERE token_hash = $1", [sha(token)])).rows[0];
    assert.ok(Number(after.idle) > Number(before.idle) && Number(after.idle) <= Number(before.end), JSON.stringify({ before, after }));

    // Logout: the CSRF proof ends the session; the cookie reads nothing after.
    const loggedOut = await call(origin, "/auth/logout", { method: "POST", headers: { origin, ...FETCH, cookie: cookie(token, csrf), "x-account-csrf": csrf } });
    assert.equal(loggedOut.status, 204);
    assert.equal((await board(token)).status, 401);
    assert.equal((await workspace(token)).status, 401);

    // Revoke: the operator ends every owner session and unused code of the bound office.
    const second = /^__Host-office-account-test=([A-Za-z0-9_-]{43});/.exec((await claim(await issue(1))).cookies[0])[1];
    assert.equal((await board(second)).status, 200);
    const spare = await issue(1);
    assert.deepEqual(await operator("owner", "session", "revoke"),
      { code: 0, out: "revoked 1 owner sessions and 1 unused claim codes\n", err: "" });
    assert.equal((await board(second)).status, 401);
    assert.equal((await claim(spare)).status, 401);
    const { rows } = await sql("SELECT count(*)::text AS n FROM account_synthetic.account_sessions WHERE revoked_at IS NULL");
    assert.equal(rows[0].n, "0");
    await account.close();
    account = null;
  });

  await t.test("seat_account can only execute the consume function; F's guard triggers refuse every other write", async () => {
    // A session that logout or revoke ended: it stays as it is.
    const { rows: [session] } = await sql("SELECT token_hash FROM account_synthetic.account_sessions WHERE revoked_at IS NOT NULL LIMIT 1");
    const one = `WHERE token_hash = '${session.token_hash}'`;
    for (const statement of [
      `UPDATE account_synthetic.account_sessions SET revoked_at = NULL ${one}`,
      `UPDATE account_synthetic.account_sessions SET idle_expires_at = idle_expires_at + 1 ${one}`,
      `UPDATE account_synthetic.account_sessions SET expires_at = expires_at + 1 ${one}`,
      `UPDATE account_synthetic.account_sessions SET account_id = 'someone' ${one}`,
      `DELETE FROM account_synthetic.account_sessions ${one}`,
      `INSERT INTO account_synthetic.account_sessions (environment, token_hash, account_id, csrf_hash, expires_at, idle_expires_at)
        VALUES ('test', '${"a".repeat(64)}', 'owner-local', '${"b".repeat(64)}', 9e15, 9e15)`,
      "UPDATE account_synthetic.accounts SET environment = environment",
      "UPDATE account_synthetic.account_memberships SET environment = environment",
      "UPDATE account_synthetic.account_workspace_mappings SET environment = environment",
      "UPDATE account_synthetic.account_room_projections SET environment = environment",
      "SELECT 1 FROM account_synthetic.account_session_claims",
      `INSERT INTO account_synthetic.account_session_claims (environment, claim_hash, office_id, account_id, session_ms, created_at, expires_at)
        VALUES ('test', '${"c".repeat(64)}', '${OFFICE}', 'owner-local', 3600000, 0, 9e15)`,
      "UPDATE office_synthetic.room_records SET record = record",
      "SELECT 1 FROM office_synthetic.room_anchors",
    ]) assert.equal(await refused(statement), "42501", statement);
    // The function itself: an unknown code is a NULL, and creates nothing.
    const { rows: [result] } = await query(asAccount, `SELECT ${SIGNATURE.replace(/\(.*/, "")}('test', $1, $2, $3, $4)::text AS ms`,
      [OFFICE, "d".repeat(64), "e".repeat(64), "f".repeat(64)]);
    assert.equal(result.ms, null);
    assert.equal((await sql("SELECT count(*)::text AS n FROM account_synthetic.account_sessions WHERE token_hash = $1", ["e".repeat(64)])).rows[0].n, "0");
  });

  await t.test("N1 task requests: off by default, refused until migrated, then owner-only on seat_account", async () => {
    const REQUESTS = { ...ON, AI_OFFICE_ACCOUNT_TASK_REQUESTS: "true" };
    const SUBMIT = "account_synthetic.submit_task_request(text, text, text, text, text, text, text, text, text)";
    const early = await startAccount({ paths, room, Pool, db, env: REQUESTS, listenPort: 0 }).catch(error => error);
    await early.close?.();
    assert.equal(early.code, "E_TASK_REQUESTS_UNAVAILABLE", "before the migration");
    assert.deepEqual(await operator("account", "requests", "migrate"),
      { code: 0, out: "task requests created; nothing started, no seat or grant\n", err: "" });
    assert.deepEqual(await operator("account", "requests", "migrate"),
      { code: 0, out: "task requests present; nothing started, no seat or grant\n", err: "" });
    assert.deepEqual(await operator("account", "roles"), { code: 0, out: "account role present; functions " +
      "account_synthetic.consume_owner_claim(text,text,text,text,text) " +
      "account_synthetic.submit_task_request(text,text,text,text,text,text,text,text,text) " +
      "account_synthetic.list_task_requests(text,text,text,text,text); password file written once, not shown\n", err: "" });
    const records = async () => (await sql("SELECT count(*)::text AS n FROM office_synthetic.room_records")).rows[0].n;
    const recordsBefore = await records();

    account = await startAccount({ paths, room, Pool, db, env: ON, listenPort: 0 });
    assert.equal(account.taskRequests, false, "off unless asked for");
    assert.equal((await call(account.origin, "/api/task-requests", { headers: FETCH })).status, 404);
    await account.close();
    account = await startAccount({ paths, room, Pool, db, env: REQUESTS, listenPort: 0 });
    assert.equal(account.taskRequests, true);
    const origin = account.origin;
    const code = await issue(1);
    const body = JSON.stringify({ code });
    const claimed = await call(origin, "/auth/local-claim", { method: "POST", body, headers: { origin, ...FETCH, "x-account-claim": "1",
      "content-type": "application/json", "content-length": Buffer.byteLength(body) } });
    assert.equal(claimed.status, 204);
    const token = /^__Host-office-account-test=([A-Za-z0-9_-]{43});/.exec(claimed.cookies[0])[1];
    const csrf = /^__Host-office-csrf-test=([A-Za-z0-9_-]{43});/.exec(claimed.cookies[1])[1];
    const request = JSON.stringify({ requestKey: "runtime-key-0001", title: "Plan the week", description: "Three items." });
    const submit = extra => call(origin, "/api/task-requests", { method: "POST", body: request, headers: { origin, ...FETCH,
      "content-type": "application/json", "content-length": Buffer.byteLength(request),
      cookie: `__Host-office-account-test=${token}; __Host-office-csrf-test=${csrf}`, "x-account-csrf": csrf, ...extra } });
    const made = await submit();
    assert.equal(made.status, 201, made.text);
    assert.equal(made.body.status, "pending");
    assert.equal((await submit()).body.replayed, true);
    assert.equal((await submit({ "x-account-csrf": "z".repeat(43) })).status, 401, "another CSRF value");
    const listed = await call(origin, "/api/task-requests", { headers: { ...FETCH, cookie: `__Host-office-account-test=${token}` } });
    assert.deepEqual(listed.body.requests.map(entry => [entry.title, entry.status]), [["Plan the week", "pending"]]);
    assert.equal(await records(), recordsBefore, "a request writes no room record, task or grant");
    assert.equal(await refused("SELECT 1 FROM account_synthetic.account_task_requests"), "42501");
    assert.equal(await refused("INSERT INTO account_synthetic.account_task_requests (environment) VALUES ('test')"), "42501");
    // After the operator revokes the owner's sessions, the same cookie writes nothing.
    assert.equal((await operator("owner", "session", "revoke")).code, 0);
    assert.equal((await submit()).status, 401);
    await account.close();
    account = null;
    // A changed function keeps the service from starting with the flag on.
    await sql(`ALTER FUNCTION ${SUBMIT} SET search_path = public, pg_temp`);
    const tampered = await startAccount({ paths, room, Pool, db, env: REQUESTS, listenPort: 0 }).catch(error => error);
    await tampered.close?.();
    assert.equal(tampered.code, "E_TASK_REQUESTS_UNAVAILABLE");
    await sql(`ALTER FUNCTION ${SUBMIT} SET search_path = pg_catalog, pg_temp`);
  });

  await t.test("N3 Dot triage: off by default, refused until migrated, then Dot accepts through the gateway and the owner sees it", async () => {
    const TRIAGE = { AI_OFFICE_TASK_TRIAGE: "true" };
    // Core with the flag but before the migration: refused, and nothing else changes.
    await core.close();
    core = null;
    const early = await startCore({ paths, Pool, db, env: TRIAGE }).catch(error => error);
    await early.close?.();
    assert.equal(early.code, "E_TASK_TRIAGE_UNAVAILABLE");
    assert.deepEqual(await operator("account", "triage", "migrate"),
      { code: 0, out: "task request triage created; nothing started, no seat or grant\n", err: "" });
    // The operator's "roles migrate" also rewrites pg_hba, which this socket-trust test setup has changed on purpose;
    // the same migrateRole runs here directly with core's own password file.
    const coreRole = await migrateRole({ pool: superuser ??= open("seat_test"), role: CORE_ROLE, password: readOwnerFile(paths.dbCoreSecret) });
    assert.deepEqual(coreRole.functions, ["account_synthetic.triage_list_task_requests(text,text,text)",
      "account_synthetic.triage_decide_task_request(text,text,text,text,text,text,text[],text)"]);
    assert.match((await operator("account", "roles")).out, /account_synthetic\.read_task_request_decisions\(text,text,text,text,text\)/);
    core = await startCore({ paths, Pool, db, env: TRIAGE });
    // Dot and Claude, through the runtime's own gateway handler and core socket.
    const dot = /^bearer (aot_[A-Za-z0-9_-]{43})$/m.exec((await operator("seat", "issue", "dot", "2")).out)[1];
    const claude = /^bearer (aot_[A-Za-z0-9_-]{43})$/m.exec((await operator("seat", "issue", "claude", "2")).out)[1];
    const gateway = buildGateway({ paths, enabled: true, triage: true });
    const mcp = async bearer => {
      const post = async (message, session, version) => gateway.handle({ method: "POST", path: "/mcp", headers: {
        host: `${GATEWAY.alias}:${GATEWAY.port}`, authorization: "Bearer " + bearer, "content-type": "application/json",
        accept: "application/json, text/event-stream", ...(session ? { "mcp-session-id": session, "mcp-protocol-version": version } : {}) },
        body: Buffer.from(JSON.stringify(message)) });
      const init = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {},
        clientInfo: { name: "test", version: "1" } } });
      const session = init.headers["mcp-session-id"], version = JSON.parse(init.body).result.protocolVersion;
      await post({ jsonrpc: "2.0", method: "notifications/initialized" }, session, version);
      let id = 1;
      return {
        tools: async () => JSON.parse((await post({ jsonrpc: "2.0", id: ++id, method: "tools/list" }, session, version)).body).result.tools.map(t => t.name),
        call: async (name, args) => JSON.parse(JSON.parse((await post({ jsonrpc: "2.0", id: ++id, method: "tools/call",
          params: { name, arguments: args } }, session, version)).body).result.content[0].text),
      };
    };
    const lead = await mcp(claude);
    assert.equal((await lead.tools()).includes("office_task_requests_pending"), false, "a lead never sees the triage tools");
    const leader = await mcp(dot);
    const pending = await leader.call("office_task_requests_pending", {});
    assert.deepEqual(pending.requests.map(entry => entry.title), ["Plan the week"]);
    const requestId = pending.requests[0].requestId;
    const decision = { requestId, decision: "accept", tasks: [{ assignee: "claude", title: "Draft the weekly plan",
      acceptance: [{ id: "c1", check: "Three items listed", evidence: "The plan text" }] }] };
    const accepted = await leader.call("office_task_request_decide", decision);
    assert.deepEqual([accepted.status, accepted.taskIds, accepted.replayed], ["accepted", [`tr-${requestId}-1`], false]);
    assert.equal((await leader.call("office_task_request_decide", decision)).replayed, true);
    assert.deepEqual((await leader.call("office_task_request_decide", { requestId, decision: "decline", reason: "No" })).code, "E_DECISION_CONFLICT");
    assert.deepEqual((await leader.call("office_task_requests_pending", {})).requests, []);
    // The owner sees the decision and the task on the real-seat board.
    account = await startAccount({ paths, room, Pool, db, env: { ...ON, AI_OFFICE_ACCOUNT_TASK_REQUESTS: "true", ...TRIAGE }, listenPort: 0 });
    const origin = account.origin;
    const body = JSON.stringify({ code: await issue(1) });
    const claimed = await call(origin, "/auth/local-claim", { method: "POST", body, headers: { origin, ...FETCH, "x-account-claim": "1",
      "content-type": "application/json", "content-length": Buffer.byteLength(body) } });
    const token = /^__Host-office-account-test=([A-Za-z0-9_-]{43});/.exec(claimed.cookies[0])[1];
    const listed = await call(origin, "/api/task-requests", { headers: { ...FETCH, cookie: `__Host-office-account-test=${token}` } });
    assert.deepEqual([listed.body.requests[0].status, listed.body.requests[0].decision.taskIds], ["accepted", [`tr-${requestId}-1`]]);
    const board = await call(origin, "/test-seat/board", { headers: { ...FETCH, cookie: `__Host-office-account-test=${token}` } });
    const linked = board.body.board.tasks.find(entry => entry.taskId === `tr-${requestId}-1`);
    assert.deepEqual([linked.state, linked.assignee], ["assigned", "claude"]);
    // seat_core still cannot touch the Account tables directly.
    const asCore = open("seat_core");
    try {
      for (const sql of ["SELECT 1 FROM account_synthetic.account_task_requests", "SELECT 1 FROM account_synthetic.account_task_request_decisions",
        "SELECT 1 FROM account_synthetic.account_sessions"]) {
        assert.equal(await query(asCore, sql).then(() => "ok", error => error.code), "42501", sql);
      }
    } finally { await asCore.end(); }
    await account.close();
    account = null;
  });

  await t.test("no claim code reached any operator output line", () => {
    assert.ok(codes.length >= 4);
    const all = printed.join("");
    for (const code of codes) assert.equal(all.includes(code), false);
    assert.doesNotMatch(all.replace(/aot_[A-Za-z0-9_-]{43}/g, ""), /[A-Za-z0-9_-]{43}/, "Only seat bearers, printed by seat issue, are that long");
  });
});
