// The opt-in Account service of the operational Test runtime on a local
// PostgreSQL (ROOM_PG_BIN, non-root), without Docker: the runtime's own init,
// postgres role, core socket and gateway handler make real seat tasks; the
// operator's explicit "account migrate" and "account bind" steps wire the owner
// board into the same database; the service starts only when enabled and bound.
// The Account rows are fake local test rows written by this test alone: no sign-in,
// provider or secret exists. The minimal PG client (socket trust) stands in for
// node-postgres, as in runtime-pg.integration.mjs.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, chmod, copyFile, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { GATEWAY, layout } from "./layout.mjs";
import { runOperator } from "./operator.mjs";
import { buildGateway, runPostgres, startCore } from "./roles.mjs";
import { probe } from "./probe.mjs";
import { startAccount } from "./account.mjs";
import { readConfig } from "./files.mjs";
import { Pool } from "../../cloudflare-room/test/support/pg-test-client.mjs";
// Test only: the minimal client has no SCRAM, so the two roles get socket trust here. In the
// image they log in over the db network with their SCRAM passwords (ACCOUNT-DB-ROLES.md).
const trustRolesOnSocket = pgData => appendFile(join(pgData, "pg_hba.conf"), "local office_seat_test seat_core,seat_account trust\n");


const ROOM = ["--office", "office-test-acct", "--room", "room-test-acct"];
const cookieOf = name => createHash("sha256").update("fake-local-cookie-" + name).digest("base64url");
const hashOf = name => createHash("sha256").update(cookieOf(name)).digest("hex");
const FETCH = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" };
const NAV = { "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };

function call(origin, path, headers) {
  const { hostname, port } = new URL(origin);
  return new Promise((resolve, reject) => {
    const req = request({ hostname, port, path, headers, agent: false }, res => {
      let text = "";
      res.setEncoding("utf8").on("data", chunk => { text += chunk; }).on("end", () => resolve({ status: res.statusCode, text,
        body: res.headers["content-type"]?.startsWith("application/json") ? JSON.parse(text) : null }));
    });
    req.on("error", reject);
    req.setTimeout(8000, () => req.destroy(new Error("Client deadline")));
    req.end();
  });
}
const board = (origin, name) => call(origin, "/test-seat/board", { ...FETCH, ...(name ? { cookie: "__Host-office-account-test=" + cookieOf(name) } : {}) });

test("operational runtime: the opt-in Account service shows the owner board from the same database", async t => {
  const bin = process.env.ROOM_PG_BIN;
  assert.ok(bin, "ROOM_PG_BIN must name a PostgreSQL bin directory");
  const root = await mkdtemp(join(tmpdir(), "seat-account-"));
  const paths = layout(root);
  const db = { host: paths.run, port: 5432 };
  const ON = { AI_OFFICE_ACCOUNT_ENABLED: "true" };
  let postgres, core, account;
  const operator = async (...args) => {
    const out = [], err = [];
    const code = await runOperator(args, { paths, bin, Pool, db, stdout: { write: text => out.push(text) },
      stderr: { write: text => err.push(text) } });
    return { code, out: out.join(""), err: err.join("") };
  };
  let fixture;
  const sql = async (text, values) => {
    fixture ??= new Pool({ host: paths.run, port: 5432, user: "seat_test", database: "office_seat_test", max: 1 });
    const client = await fixture.connect();
    try { return await client.query(text, values); } finally { client.release(); }
  };
  t.after(async () => {
    await fixture?.end().catch(() => {});
    await account?.close().catch(() => {});
    await core?.close().catch(() => {});
    await postgres?.stop().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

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
  core = await startCore({ paths, Pool, db });
  const room = await readConfig(paths.config);

  await t.test("the service is off until enabled, and unbound until the operator binds an existing Account office", async () => {
    assert.equal((await startAccount({ paths, room, Pool, db }).catch(error => error)).code, "E_ACCOUNT_DISABLED");
    assert.equal((await startAccount({ paths, room, Pool, db, env: ON }).catch(error => error)).code, "E_NOT_BOUND");
    assert.deepEqual(await operator("account", "migrate"), { code: 0, out: "account schema created; binding table created\n", err: "" });
    assert.deepEqual(await operator("account", "migrate"), { code: 0, out: "account schema present; binding table present\n", err: "" });
    // No Account office exists, and nothing here creates one.
    const refused = await operator("account", "bind", "--account-office", "office-acct-a", "--account-room", "room-acct-a");
    assert.deepEqual([refused.code, refused.err], [1, "refused E_NO_ACCOUNT_OFFICE\n"]);
    await assert.rejects(stat(paths.accountConfig));
    assert.equal((await operator("account", "bind", "--account-office", "office-test-x", "--account-room", "room-acct-a")).code, 1);
    assert.equal((await operator("account", "bind", "--account-office", "office-acct-a")).code, 2);
  });

  await t.test("with fake local Account rows the binding is recorded once and grants nothing", async () => {
    const now = Date.now(), day = 86400000;
    await sql("INSERT INTO account_synthetic.account_offices VALUES ('test', 'office-acct-a')");
    await sql("INSERT INTO account_synthetic.account_room_projections VALUES ('test', 'office-acct-a', 'room-acct-a', 'Test workspace', 'open', 1, 1)");
    await sql("INSERT INTO account_synthetic.account_workspace_mappings VALUES ('test', 'office-acct-a', 'room-acct-a')");
    for (const [name, role] of [["owner-a", "owner"], ["member-a", "member"]]) {
      await sql("INSERT INTO account_synthetic.accounts (environment, account_id) VALUES ('test', $1)", [name]);
      await sql("INSERT INTO account_synthetic.account_memberships VALUES ('test', 'office-acct-a', $1, $2, NULL)", [name, role]);
      await sql(`INSERT INTO account_synthetic.account_sessions (environment, token_hash, account_id, csrf_hash, expires_at, idle_expires_at)
        VALUES ('test', $1, $2, $3, $4, $4)`, [hashOf(name), name, createHash("sha256").update("csrf" + name).digest("hex"), now + day]);
    }
    const before = (await sql("SELECT count(*)::text AS n FROM account_synthetic.account_memberships")).rows[0].n;
    assert.deepEqual(await operator("account", "bind", "--account-office", "office-acct-a", "--account-room", "room-acct-a"),
      { code: 0, out: "account office-acct-a bound to office-test-acct room-test-acct; no account, session or grant created\n", err: "" });
    assert.equal((await stat(paths.accountConfig)).mode & 0o777, 0o600);
    const other = await operator("account", "bind", "--account-office", "office-acct-b", "--account-room", "room-acct-b");
    assert.deepEqual([other.code, other.err], [1, "refused E_ACCOUNT_CONFIGURED\n"]);
    assert.equal((await operator("account", "bind", "--account-office", "office-acct-a", "--account-room", "room-acct-a")).out,
      "account office-acct-a already bound to office-test-acct room-test-acct; no account, session or grant created\n");
    assert.equal((await sql("SELECT count(*)::text AS n FROM account_synthetic.account_memberships")).rows[0].n, before);
  });

  await t.test("enabled and bound, the owner reads the room's current seat tasks; others read unknown", async () => {
    // Real seat tasks through the runtime's own gateway handler and core socket.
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
    await probe("flow", "task-one", bearers, sender);
    // Without its own role the service refuses; it never falls back to the superuser.
    assert.equal((await startAccount({ paths, room, Pool, db, env: ON, listenPort: 0 }).catch(error => error)).code,
      "E_ACCOUNT_ROLE_MISSING");
    assert.deepEqual(await operator("account", "roles"),
      { code: 0, out: "account role created; claims grants absent; password file written once, not shown\n", err: "" });
    assert.equal((await stat(paths.dbAccountSecret)).mode & 0o777, 0o600);
    account = await startAccount({ paths, room, Pool, db, env: ON, listenPort: 0 });
    assert.equal(account.officePage, false, "No scene is mounted, so there is no Office page");
    assert.match(new URL(account.origin).hostname, /^127\.0\.0\.1$/);
    const owner = await board(account.origin, "owner-a");
    assert.equal(owner.status, 200);
    assert.ok(owner.body.board.tasks.some(task => task.taskId === "task-one"), JSON.stringify(owner.body.board.tasks.map(task => task.taskId)));
    const text = JSON.stringify(owner.body);
    for (const secret of Object.values(bearers)) assert.ok(!text.includes(secret));
    assert.doesNotMatch(text, /grant-seat|seat-credential|"synthetic"/);
    for (const name of ["member-a", "nobody", undefined]) assert.equal((await board(account.origin, name)).status, 401, String(name));
    for (const bearer of Object.values(bearers)) {
      assert.equal((await call(account.origin, "/test-seat/board", { ...FETCH, cookie: "__Host-office-account-test=" + bearer })).status, 401);
    }
    assert.equal((await call(account.origin, "/", NAV)).status, 404);
    for (const path of ["/auth/google/test-login", "/auth/email/test-login"]) assert.equal((await call(account.origin, path, NAV)).status, 404);
    await account.close();
    account = null;
  });

  await t.test("a mounted pre-rendered scene adds the Office page; a removed room stops the service from starting", async t2 => {
    const scene = process.env.OFFICE_PREVIEW_TEST_SCENE;
    if (scene) {
      await mkdir(dirname(paths.scene), { recursive: true });
      await copyFile(scene, paths.scene);
      await chmod(paths.scene, 0o644);
      account = await startAccount({ paths, room, Pool, db, env: ON, listenPort: 0 });
      assert.equal(account.officePage, true);
      const page = await call(account.origin, "/", NAV);
      assert.equal(page.status, 200);
      assert.match(page.text, /<body data-board-source="test-seat">/);
      await account.close();
      account = null;
      await rm(paths.scene);
    } else {
      t2.diagnostic("OFFICE_PREVIEW_TEST_SCENE not set: the Office page step was not run");
    }
    await sql("DELETE FROM office_synthetic.room_records WHERE record = 'seat-generation'");
    assert.equal((await startAccount({ paths, room, Pool, db, env: ON, listenPort: 0 }).catch(error => error)).code, "E_NOT_BOUND");
  });
});
