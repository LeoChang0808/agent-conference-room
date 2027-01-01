// The operational runtime's init, restart, backup, restore quarantine and kill
// switch on a local PostgreSQL (ROOM_PG_BIN, non-root), without Docker: real
// postgres processes on a persistent data directory, core on its Unix socket,
// the gateway handler in process talking to core over that socket. The
// database listens on its socket only. node-postgres is replaced here by the
// repository's minimal test client (local trust), so password logins over TCP
// are not exercised; Docker and PostgreSQL 17 are Dot's run.
import assert from "node:assert/strict";
import { appendFile, chmod, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { layout, GATEWAY } from "./layout.mjs";
import { runOperator } from "./operator.mjs";
import { buildGateway, runPostgres, startCore } from "./roles.mjs";
import { probe } from "./probe.mjs";
import { socketQuery } from "./pg-cluster.mjs";
import { copyData } from "./copy-data.mjs";
import { Pool } from "../../cloudflare-room/test/support/pg-test-client.mjs";
// Test only: the minimal client has no SCRAM, so the core role gets socket trust here. In the
// image it logs in over the db network with its SCRAM password (ACCOUNT-DB-ROLES.md).
const trustRolesOnSocket = pgData => appendFile(join(pgData, "pg_hba.conf"), "local office_seat_test seat_core,seat_account trust\n");

const ROOM = ["--office", "office-test-ops", "--room", "room-test-ops"];
const mode = async path => (await lstat(path)).mode & 0o777;

test("operational runtime: init, seats, restart, backup, restore quarantine, kill switch", async t => {
  const bin = process.env.ROOM_PG_BIN;
  assert.ok(bin, "ROOM_PG_BIN must name a PostgreSQL bin directory");
  const root = await mkdtemp(join(tmpdir(), "seat-runtime-"));
  const paths = layout(root);
  const db = { host: paths.run, port: 5432 };
  let postgres, core;
  const bearerLog = [];
  const operator = async (...args) => {
    const out = [], err = [];
    const code = await runOperator(args, { paths, bin, Pool, db, stdout: { write: text => out.push(text) },
      stderr: { write: text => err.push(text) } });
    return { code, out: out.join(""), err: err.join("") };
  };
  const issue = async () => {
    const bearers = {};
    for (const seat of ["dot", "claude", "grok"]) {
      const result = await operator("seat", "issue", seat, "2");
      assert.equal(result.code, 0, result.err);
      bearers[seat] = /^bearer (aot_[A-Za-z0-9_-]{43})$/m.exec(result.out)[1];
      bearerLog.push(bearers[seat]);
    }
    return bearers;
  };
  const startAll = async () => {
    const controller = new AbortController();
    const done = runPostgres({ signal: controller.signal, say: () => {}, paths, bin, Pool, listen: "" });
    for (let i = 0; i < 300; i++) {
      try { await stat(paths.ready("postgres")); break; } catch { await new Promise(r => setTimeout(r, 50)); }
    }
    postgres = { stop: async () => { controller.abort(); await done; await rm(paths.ready("postgres"), { force: true }); } };
    core = await startCore({ paths, Pool, db });
  };
  const stopAll = async () => {
    await core?.close();
    core = null;
    await postgres?.stop();
    postgres = null;
  };
  const sender = () => {
    const gateway = buildGateway({ paths, enabled: true });
    return async ({ headers, body }) => {
      const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
      const r = await gateway.handle({ method: "POST", path: "/mcp", headers: { host: `${GATEWAY.alias}:${GATEWAY.port}`, ...lower },
        body: Buffer.from(body) });
      return { status: r.status, headers: r.headers, text: r.body ?? "" };
    };
  };
  t.after(async () => {
    await stopAll().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  await t.test("init makes owner-only state, engages the kill switch and issues no seat", async () => {
    // As in the image: /tmp is a shared 1777 directory and the data mount point starts 1777.
    await mkdir(join(root, "tmp"), { mode: 0o755 });
    await chmod(join(root, "tmp"), 0o1777);
    await mkdir(paths.pgData, { recursive: true });
    await chmod(paths.pgData, 0o1777);
    assert.deepEqual(await operator("init", ...ROOM), { code: 0, out: "initialized office-test-ops room-test-ops; kill switch on; no seat issued\n", err: "" });
    assert.equal(await mode(paths.dbCoreSecret), 0o600);
    await trustRolesOnSocket(paths.pgData);
    for (const dir of [paths.state, join(root, "secrets/db"), join(root, "secrets/link"), paths.control]) assert.equal(await mode(dir), 0o700, dir);
    for (const file of [paths.config, paths.dbSecret, paths.linkSecret]) assert.equal(await mode(file), 0o600, file);
    assert.equal(await mode(paths.pgData), 0o700);
    assert.equal(await mode(paths.run), 0o700);
    await stat(paths.checkpoint);
    await stat(join(paths.control, "kill"));
    const again = await operator("init", ...ROOM);
    assert.deepEqual([again.code, again.err], [1, "refused E_ALREADY_INITIALIZED\n"]);
    assert.equal((await operator("init", "--office", "office-syn-a", "--room", "room-test-ops")).code, 1);
  });

  await t.test("started, the gateway is off until the kill switch is released, then three seats work over the socket", async () => {
    await startAll();
    assert.equal(await mode(paths.socket), 0o600);
    assert.ok((await lstat(paths.socket)).isSocket());
    const { rows } = await socketQuery(Pool, paths.run, "office_seat_test",
      "SELECT count(*)::text AS n FROM office_synthetic.room_records WHERE record LIKE 'seat-credential:%'");
    assert.equal(rows[0].n, "0");
    await probe("off", null, null, sender());
    assert.deepEqual(await operator("kill", "off"), { code: 0, out: "kill switch off\n", err: "" });
    const bearers = await issue();
    await probe("flow", "task-one", bearers, sender());
    t.bearers = bearers;
  });

  await t.test("no raw bearer in the database, checkpoint, config or secrets", async () => {
    const { rows } = await socketQuery(Pool, paths.run, "office_seat_test", "SELECT value::text AS value FROM office_synthetic.room_records");
    const files = await Promise.all([paths.config, paths.checkpoint, paths.dbSecret, paths.linkSecret].map(p => readFile(p, "utf8")));
    const everything = JSON.stringify(rows) + files.join("\n");
    for (const bearer of bearerLog) assert.ok(!everything.includes(bearer));
  });

  await t.test("a restart keeps the data and the seats", async () => {
    await stopAll();
    await startAll();
    await probe("reads", "task-one", t.bearers, sender());
  });

  await t.test("a restored older database is quarantined until reset-all and fresh seats", async () => {
    await stopAll();
    const backup = join(root, "backup");
    await mkdir(backup, { mode: 0o700 });
    await copyData({ from: paths.pgData, to: backup });
    assert.equal(await mode(backup), 0o700);
    await startAll();
    assert.equal((await operator("seat", "revoke", "grok")).code, 0);
    await stopAll();
    await rm(paths.pgData, { recursive: true });
    await mkdir(paths.pgData);
    await chmod(paths.pgData, 0o1777);
    await copyData({ from: backup, to: paths.pgData });
    assert.equal(await mode(paths.pgData), 0o700);
    await startAll();
    await probe("refused", null, t.bearers, sender());
    const reset = await operator("reset-all");
    assert.equal(reset.code, 0, reset.err);
    await probe("refused", null, t.bearers, sender());
    const fresh = await issue();
    await probe("flow", "task-two", fresh, sender());
    await probe("reads", "task-one", fresh, sender());
    t.bearers = fresh;
  });

  await t.test("the kill switch stops both gateway and core at once, and release restores service", async () => {
    assert.equal((await operator("kill", "on")).code, 0);
    await probe("off", null, t.bearers, sender());
    assert.equal((await operator("kill", "status")).out, "kill switch on\n");
    assert.equal((await operator("kill", "off")).code, 0);
    await probe("reads", "task-two", t.bearers, sender());
  });

  await t.test("unsafe secrets and a taken socket path stop core from starting", async () => {
    await core.close();
    core = null;
    await chmod(paths.dbCoreSecret, 0o640);
    await assert.rejects(startCore({ paths, Pool, db }), { code: "E_SECRET_UNSAFE" });
    await chmod(paths.dbCoreSecret, 0o600);
    // Without its own role's password file core refuses; it never falls back to the superuser.
    await rename(paths.dbCoreSecret, paths.dbCoreSecret + ".aside");
    await assert.rejects(startCore({ paths, Pool, db }), { code: "E_CORE_ROLE_MISSING" });
    await rename(paths.dbCoreSecret + ".aside", paths.dbCoreSecret);
    await rm(paths.socket, { force: true });
    await writeFile(paths.socket, "not a socket");
    await assert.rejects(startCore({ paths, Pool, db }), { code: "E_SOCKET_PATH_TAKEN" });
    await rm(paths.socket);
    core = await startCore({ paths, Pool, db });
    await probe("reads", "task-two", t.bearers, sender());
  });

  await t.test("the operator refuses bad commands and never prints a secret", async () => {
    for (const args of [[], ["seat"], ["seat", "issue", "dot"], ["seat", "issue", "nobody", "1"], ["kill"], ["kill", "maybe"],
      ["init", "--office", "office-test-ops"], ["reconcile", "x"], ["seat", "reset-all"]]) {
      const result = await operator(...args);
      assert.ok(result.code === 2 || result.code === 1, args.join(" "));
      assert.equal(result.out, "");
    }
    assert.equal((await operator("seat", "issue", "dot", "25")).code, 2);
    for (const args of [["roles"], ["roles", "drop"], ["account", "roles", "x"]]) assert.equal((await operator(...args)).code, 2, args.join(" "));
    // An existing install made before the core role: roles migrate creates nothing new twice and reports the pg_hba state.
    const again = await operator("roles", "migrate");
    assert.equal(again.code, 1, "the test's extra socket line makes pg_hba unexpected, so it is refused");
    assert.equal(again.err, "refused E_HBA_UNEXPECTED\n");
    const secret = (await readFile(paths.dbSecret, "utf8")).trim();
    assert.ok(!(await readdir(root)).includes(secret));
  });
});
