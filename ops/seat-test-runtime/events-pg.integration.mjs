// Optional MCP Events (package K) in the operational runtime on a local PostgreSQL
// (ROOM_PG_BIN, non-root), without Docker: operator init, `events enable`, core with
// AI_OFFICE_EVENTS_ENABLED on its Unix socket, and the gateway in process with only the
// signed events client. Delivery goes to the synthetic callback inside core; nothing
// is resolved or contacted. As in runtime-pg.integration.mjs, the minimal test client
// has no SCRAM, so seat_core gets socket trust here.
import assert from "node:assert/strict";
import { appendFile, chmod, lstat, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GATEWAY, layout } from "./layout.mjs";
import { runOperator } from "./operator.mjs";
import { buildGateway, runPostgres, startCore } from "./roles.mjs";
import { socketQuery } from "./pg-cluster.mjs";
import { EVENTS_FLAG, readEventsConfig } from "./events.mjs";
import { Pool } from "../../cloudflare-room/test/support/pg-test-client.mjs";
import { created, report, secret, session, write } from "../../cloudflare-room/test/contracts/mcp-events-integration-world.mjs";
import { signatureValid } from "../../cloudflare-room/test/contracts/mcp-events-delivery-cases.mjs";

const ROOM = ["--office", "office-test-ev", "--room", "room-test-ev"];
const TENANT = "tenant-ops-a";
const CALLBACK_HOST = "dot.office-synthetic.net";
const CALLBACK = `https://${CALLBACK_HOST}/hooks/office`;
const ON = { [EVENTS_FLAG]: "true" };
const mode = async path => (await lstat(path)).mode & 0o777;
const subscribe = key => ({ name: "office.completion.ready", arguments: {}, delivery: { mode: "webhook", url: CALLBACK, secret: key },
  cursor: null });

test("operational runtime with MCP Events: enable, core-held records and key, signed link, synthetic delivery", async t => {
  const bin = process.env.ROOM_PG_BIN;
  assert.ok(bin, "ROOM_PG_BIN must name a PostgreSQL bin directory");
  const root = await mkdtemp(join(tmpdir(), "seat-events-"));
  const paths = layout(root);
  const db = { host: paths.run, port: 5432 };
  let postgres, core;
  // Every core started here is closed at the end, even one a failed step left behind.
  const started = [];
  const coreWith = async env => { const value = await startCore({ paths, Pool, db, env }); started.push(value); return value; };
  const operator = async (...args) => {
    const out = [], err = [];
    const code = await runOperator(args, { paths, bin, Pool, db, stdout: { write: text => out.push(text) },
      stderr: { write: text => err.push(text) } });
    return { code, out: out.join(""), err: err.join("") };
  };
  const startPostgres = async () => {
    const controller = new AbortController();
    const done = runPostgres({ signal: controller.signal, say: () => {}, paths, bin, Pool, listen: "" });
    for (let i = 0; i < 300; i++) {
      try { await stat(paths.ready("postgres")); break; } catch { await new Promise(r => setTimeout(r, 50)); }
    }
    postgres = { stop: async () => { controller.abort(); await done; await rm(paths.ready("postgres"), { force: true }); } };
  };
  const stopAll = async () => {
    for (const value of started.splice(0)) await value.close().catch(() => {});
    core = null;
    await postgres?.stop();
    postgres = null;
  };
  // The ops gateway answers only its own Host; the shared fixture session sends another, so rewrite it.
  const gatewayOf = events => {
    const gateway = buildGateway({ paths, enabled: true, events });
    return { handle: request => gateway.handle({ ...request, headers: { ...request.headers, host: `${GATEWAY.alias}:${GATEWAY.port}` } }) };
  };
  const bearers = {};
  t.after(async () => {
    await stopAll().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  await t.test("init, then events enable writes the key once, the config, and grants seat_core alone", async () => {
    await mkdir(join(root, "tmp"), { mode: 0o755 });
    await chmod(join(root, "tmp"), 0o1777);
    await mkdir(paths.pgData, { recursive: true });
    await chmod(paths.pgData, 0o1777);
    assert.equal((await operator("init", ...ROOM)).code, 0);
    await appendFile(join(paths.pgData, "pg_hba.conf"), "local office_seat_test seat_core,seat_account trust\n");
    await startPostgres();
    // Without the events-secret volume (its directory) nothing is written.
    const missing = await operator("events", "enable", "--tenant", TENANT, "--callback-host", CALLBACK_HOST);
    assert.deepEqual([missing.code, missing.err], [1, "refused E_EVENTS_VOLUME_MISSING\n"]);
    await assert.rejects(stat(paths.eventsConfig), { code: "ENOENT" });
    await mkdir(join(root, "secrets/events"), { mode: 0o700 });
    for (const args of [["events"], ["events", "enable"], ["events", "enable", "--tenant", TENANT],
      ["events", "enable", "--tenant", TENANT, "--callback-host"], ["events", "enable", "--tenant", TENANT, "--host", CALLBACK_HOST]]) {
      const result = await operator(...args);
      assert.deepEqual([result.code, result.out], [2, ""], args.join(" "));
    }
    for (const [tenant, host] of [["company-a", CALLBACK_HOST], [TENANT, "receiver.example.net"], [TENANT, "localhost"]]) {
      const result = await operator("events", "enable", "--tenant", tenant, "--callback-host", host);
      assert.deepEqual([result.code, result.err], [1, "refused E_EVENTS_INVALID\n"], `${tenant} ${host}`);
    }
    const enabled = await operator("events", "enable", "--tenant", TENANT, "--callback-host", CALLBACK_HOST);
    assert.equal(enabled.code, 0, enabled.err);
    assert.equal(enabled.out, `events enabled for ${TENANT}; 1 synthetic callback host(s); sealing key written once, not shown; ` +
      "core role present, events table granted\n");
    assert.equal(await mode(paths.eventsKey), 0o600);
    assert.equal(await mode(paths.eventsConfig), 0o600);
    assert.deepEqual(readEventsConfig(paths.eventsConfig), { tenant: TENANT, callbackHosts: [CALLBACK_HOST] });
    const key = await readFile(paths.eventsKey, "utf8");
    assert.ok(!enabled.out.includes(key));
    // Again with the same tenant and host: nothing rewritten. Another tenant or host list: refused.
    const again = await operator("events", "enable", "--tenant", TENANT, "--callback-host", CALLBACK_HOST);
    assert.equal(again.code, 0, again.err);
    assert.match(again.out, /^events present for tenant-ops-a;/);
    assert.equal(await readFile(paths.eventsKey, "utf8"), key, "the sealing key is written once");
    for (const args of [["--tenant", "tenant-ops-b", "--callback-host", CALLBACK_HOST],
      ["--tenant", TENANT, "--callback-host", CALLBACK_HOST, "--callback-host", "dot-2.office-synthetic.net"]]) {
      const result = await operator("events", "enable", ...args);
      assert.deepEqual([result.code, result.err], [1, "refused E_EVENTS_CONFIG_CONFLICT\n"], args.join(" "));
    }
    const { rows: [grants] } = await socketQuery(Pool, paths.run, "office_seat_test", `SELECT
      pg_catalog.has_table_privilege('seat_core', 'office_mcp_events.records', 'SELECT,INSERT,UPDATE,DELETE')::text AS core,
      pg_catalog.has_table_privilege('seat_core', 'office_mcp_events.records', 'TRUNCATE')::text AS truncate,
      pg_catalog.has_schema_privilege('seat_core', 'office_mcp_events', 'CREATE')::text AS schema_create`);
    assert.deepEqual(grants, { core: "true", truncate: "false", schema_create: "false" });
    assert.equal((await operator("kill", "off")).code, 0);
    for (const seat of ["dot", "claude"]) {
      const issued = await operator("seat", "issue", seat, "2");
      assert.equal(issued.code, 0, issued.err);
      bearers[seat] = /^bearer (aot_[A-Za-z0-9_-]{43})$/m.exec(issued.out)[1];
    }
  });

  await t.test("events off: core serves the seat gate alone and the gateway offers no events capability", async () => {
    core = await coreWith({});
    assert.equal(core.events, null);
    const dot = await session(gatewayOf(false), bearers.dot);
    assert.deepEqual(dot.capabilities, { tools: {} });
    // A gateway that asks anyway is refused by core: the events path does not exist there.
    const asking = await session(gatewayOf(true), bearers.dot);
    assert.equal((await asking.rpc("events/list")).error?.code, -32603);
    await core.close();
    core = null;
  });

  await t.test("events on: subscribe over the signed link, a committed report, a signed synthetic delivery", async () => {
    core = await coreWith(ON);
    assert.equal(core.events.tenant, TENANT);
    // The runtime serves exactly the configured tenant, room and Dot seat.
    assert.equal(core.events.runtime.events.owner, `owner.${TENANT}.test.office-test-ev.room-test-ev.dot`);
    const gateway = gatewayOf(true);
    const dot = await session(gateway, bearers.dot);
    const claude = await session(gateway, bearers.claude);
    assert.deepEqual(dot.capabilities, { tools: {}, events: {} });
    assert.deepEqual(claude.capabilities, { tools: {} });
    assert.equal((await claude.rpc("events/subscribe", subscribe(secret()))).error.code, -32601, "core refuses a lead");
    const key = secret();
    const subscribed = await dot.rpc("events/subscribe", subscribe(key));
    assert.match(subscribed.result?.id ?? "", /^sub_/, JSON.stringify(subscribed));
    assert.equal(core.events.callback.stats().verifications, 1);
    assert.ok(!(await dot.call("office_task_write", created("t1"))).error);
    assert.ok(!(await claude.call("office_task_write", write("t1", "task.acknowledged", 1, "a1", {}))).error);
    assert.ok(!(await claude.call("office_task_write", write("t1", "task.started", 2, "a2", {}))).error);
    assert.ok(!(await claude.call("office_task_write", report("t1"))).error);
    await core.events.runtime.tick();
    const [receipt] = core.events.callback.receipts();
    assert.ok(receipt, JSON.stringify(core.events.runtime.stats()));
    const envelope = JSON.parse(receipt.body);
    assert.deepEqual(envelope.data, { taskId: "t1", officeEventId: "r3" });
    assert.equal(receipt.subscriptionId, subscribed.result.id);
    assert.ok(signatureValid(receipt.signature, key, receipt.id, receipt.timestamp, receipt.body));
    // Records are in core's database, the signing secret only sealed; the gateway side holds none of it.
    const { rows } = await socketQuery(Pool, paths.run, "office_seat_test", "SELECT key, value::text AS value FROM office_mcp_events.records");
    assert.ok(rows.some(row => row.key.startsWith("sub")), rows.map(row => row.key).join());
    const everything = JSON.stringify(rows) + await readFile(paths.eventsConfig, "utf8");
    assert.ok(!everything.includes(key.slice(6)), "no clear signing secret");
    for (const bearer of Object.values(bearers)) assert.ok(!everything.includes(bearer));
    t.key = key;
  });

  await t.test("a restart keeps the subscription; the kill switch stops events at core", async () => {
    await core.close();
    core = await coreWith(ON);
    const dot = await session(gatewayOf(true), bearers.dot);
    const listed = await dot.rpc("events/list");
    assert.ok(Array.isArray(listed.result?.events), JSON.stringify(listed));
    assert.equal((await operator("kill", "on")).code, 0);
    const off = await gatewayOf(true).handle({ method: "POST", path: "/mcp", headers: { authorization: "Bearer " + bearers.dot,
      "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })) });
    assert.equal(off.status, 503);
    assert.equal((await operator("kill", "off")).code, 0);
  });

  await t.test("core refuses to start with events on but the key or config unsafe or missing", async () => {
    await core.close();
    core = null;
    await chmod(paths.eventsKey, 0o640);
    await assert.rejects(coreWith(ON), { code: "E_EVENTS_KEY_UNSAFE" });
    await chmod(paths.eventsKey, 0o600);
    await chmod(paths.eventsConfig, 0o644);
    await assert.rejects(coreWith(ON), { code: "E_EVENTS_CONFIG_UNSAFE" });
    await chmod(paths.eventsConfig, 0o600);
    core = await coreWith(ON);
  });
});
