// The postgres and core roles on a local PostgreSQL (ROOM_PG_BIN, non-root), and
// the harness's three-seat flow through the real gateway handler against the
// real P1 gate in process. It is not the Docker topology: no containers,
// networks, package-A transport or TCP (the server listens on its socket only).
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runPostgres } from "./postgres-role.mjs";
import { prepareCore, query, runCore } from "./core-role.mjs";
import { buildGateway } from "./gateway-role.mjs";
import { checkBoundary, checkKillSwitch, checkThreeSeats } from "./harness-role.mjs";
import { NET, SEATS } from "./fixture.mjs";
// The repository's own minimal test driver (trust on a local socket); the image uses node-postgres 8.23.1.
import { Pool } from "../../cloudflare-room/test/support/pg-test-client.mjs";

const inProcess = gateway => async ({ method = "POST", path = "/mcp", headers = {}, body }) => {
  const lower = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  const response = await gateway.handle({ method, path, headers: { host: `${NET.gateway.alias}:${NET.gateway.port}`, ...lower },
    body: body === undefined ? undefined : Buffer.from(body) });
  return { status: response.status, headers: response.headers, text: response.body ?? "" };
};

test("postgres and core roles, then three seats through the gateway and the P1 gate", async t => {
  const bin = process.env.ROOM_PG_BIN;
  assert.ok(bin, "ROOM_PG_BIN must name a PostgreSQL bin directory");
  const dir = await mkdtemp(join(tmpdir(), "seat-topology-"));
  const paths = { pgData: join(dir, "data"), pgSocket: dir, dbHandoff: join(dir, "db", "password"),
    seatDirectory: join(dir, "seat"), control: join(dir, "control"), ready: role => join(dir, "ready-" + role) };
  await mkdir(join(dir, "db"), { mode: 0o700 });
  await mkdir(paths.control, { mode: 0o700 });
  const stop = new AbortController(), said = [];
  const server = runPostgres({ signal: stop.signal, bin, paths, say: line => said.push(line), listen: "", Pool });
  let core;
  t.after(async () => {
    await core?.pool.end();
    stop.abort();
    await server.catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  // Wait for the database the role creates, as core does in the topology.
  core = await prepareCore({ signal: stop.signal, paths, db: { host: dir, port: 5432 }, Pool });
  assert.deepEqual(said, ["seat_topology_postgres_ready"]);
  assert.equal((await stat(paths.dbHandoff)).mode & 0o777, 0o600);
  assert.equal((await readFile(paths.ready("postgres"), "utf8")), "ready\n");

  await t.test("core issued three credentials and the self-check rotated Grok's", async () => {
    assert.deepEqual(Object.keys(core.bearers), SEATS);
    for (const seat of SEATS) {
      assert.match(core.bearers[seat], /^aot_[A-Za-z0-9_-]{43}$/);
      assert.equal((await core.gate.inspect(core.bearers[seat])).seat, seat);
    }
    const { rows } = await query(core.pool, "SELECT record, value::text AS value FROM office_synthetic.room_records");
    const text = JSON.stringify(rows);
    for (const seat of SEATS) assert.ok(!text.includes(core.bearers[seat]), "no raw bearer in the database");
    assert.equal(rows.filter(row => row.record.startsWith("seat-credential:")).length, 4);
    const checkpoint = await readFile(join(paths.seatDirectory, "checkpoint.json"), "utf8");
    for (const seat of SEATS) assert.ok(!checkpoint.includes(core.bearers[seat]));
  });

  await t.test("the harness flow passes through the gateway with the real P1 gate", async () => {
    const gateway = buildGateway({ gate: core.gate, enabled: true, paths });
    const send = inProcess(gateway);
    await checkBoundary(send, core.bearers);
    await checkThreeSeats(send, core.bearers);
    await checkKillSwitch(send, core.bearers, { control: paths.control, wired: true });
  });

  await t.test("a quarantined checkpoint stops every seat through the gateway", async () => {
    await rm(join(paths.seatDirectory, "checkpoint.json"));
    const gateway = buildGateway({ gate: core.gate, enabled: true, paths });
    const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25",
      capabilities: {}, clientInfo: { name: "h", version: "1" } } });
    for (const seat of SEATS) {
      const response = await inProcess(gateway)({ headers: { authorization: "Bearer " + core.bearers[seat],
        "content-type": "application/json", accept: "application/json, text/event-stream" }, body: init });
      assert.equal(response.status, 401, seat);
    }
  });
});

test("the core role, unwired, hands the bearers over, reports ready and stops on signal", async t => {
  const bin = process.env.ROOM_PG_BIN;
  const dir = await mkdtemp(join(tmpdir(), "seat-core-"));
  const paths = { pgData: join(dir, "data"), pgSocket: dir, dbHandoff: join(dir, "db", "password"),
    seatHandoff: join(dir, "seats", "bearers.json"), serviceHandoff: join(dir, "service", "identity.json"),
    seatDirectory: join(dir, "seat"), control: join(dir, "control"), ready: role => join(dir, "ready-" + role) };
  for (const sub of ["db", "seats", "service", "control"]) await mkdir(join(dir, sub), { mode: 0o700 });
  const stopDb = new AbortController(), stopCore = new AbortController(), said = [];
  const server = runPostgres({ signal: stopDb.signal, bin, paths, say: () => {}, listen: "", Pool });
  t.after(async () => {
    stopCore.abort();
    stopDb.abort();
    await server.catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  const running = runCore({ signal: stopCore.signal, say: line => said.push(line), adapter: { wired: false }, paths,
    db: { host: dir, port: 5432 }, Pool });
  for (let i = 0; i < 600 && !said.includes("seat_topology_core_ready"); i++) await delay(50);
  assert.deepEqual(said, ["seat_topology_core_three_seats_checked", "seat_topology_core_adapter_unwired", "seat_topology_core_ready"]);
  assert.equal((await stat(paths.seatHandoff)).mode & 0o777, 0o600);
  const bearers = JSON.parse(await readFile(paths.seatHandoff, "utf8"));
  assert.deepEqual(Object.keys(bearers), SEATS);
  for (const seat of SEATS) assert.match(bearers[seat], /^aot_[A-Za-z0-9_-]{43}$/);
  // Unwired, no service identity is made.
  await assert.rejects(access(paths.serviceHandoff));
  await access(paths.ready("core"));
  stopCore.abort();
  await running;
});
