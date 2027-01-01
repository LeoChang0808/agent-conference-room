// The smoke harness of the seat fixture, on the edge network only. It reaches
// nothing but the gateway: it checks that the database, the core and any
// address outside the project are out of reach, then drives the gateway with
// the three fixture bearers. Output is fixed markers; no bearer, session ID or
// body is printed.
import { lookup } from "node:dns/promises";
import { connect } from "node:net";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { readWhenReady } from "./handoff.mjs";
import { acknowledged, createdFor } from "./seat-flow.mjs";
import { NET, PATHS, SEATS, WAIT_MS } from "./fixture.mjs";

const VERSION = "2025-11-25";
const fail = step => { throw Object.assign(new Error("E_SMOKE"), { code: "E_SMOKE", step }); };
const expect = (condition, step) => { if (!condition) fail(step); };

/** A fetch-based sender for the gateway inside the project network. */
export function httpSender(base = `http://${NET.gateway.alias}:${NET.gateway.port}`) {
  return async ({ method = "POST", path = "/mcp", headers = {}, body }) => {
    const response = await fetch(base + path, { method, headers, body, redirect: "error", signal: AbortSignal.timeout(10000) });
    const text = await response.text();
    return { status: response.status, headers: Object.fromEntries(response.headers), text };
  };
}

const rpc = (id, method, params) => JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
const headersFor = (bearer, session) => ({ authorization: "Bearer " + bearer, "content-type": "application/json",
  accept: "application/json, text/event-stream", ...(session ? { "mcp-session-id": session, "mcp-protocol-version": VERSION } : {}) });

/** One MCP session for one seat, through the gateway only. */
async function openSeat(send, bearer) {
  const init = await send({ headers: headersFor(bearer), body: rpc(1, "initialize", { protocolVersion: VERSION,
    capabilities: {}, clientInfo: { name: "seat-fixture-harness", version: "1" } }) });
  expect(init.status === 200, "initialize");
  const session = init.headers["mcp-session-id"];
  expect(typeof session === "string", "session");
  const ready = await send({ headers: headersFor(bearer, session), body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
  expect(ready.status === 202, "initialized");
  let id = 10;
  const call = async (name, args) => {
    const response = await send({ headers: headersFor(bearer, session), body: rpc(id++, "tools/call", { name, arguments: args }) });
    expect(response.status === 200, "call:" + name);
    const { result } = JSON.parse(response.text);
    return { error: result.isError === true, value: JSON.parse(result.content[0].text) };
  };
  const list = async () => JSON.parse((await send({ headers: headersFor(bearer, session), body: rpc(2, "tools/list") })).text).result.tools;
  return { session, call, list };
}

export async function checkIsolation({ resolve = lookup, reach = reachable } = {}) {
  for (const name of [NET.postgres.host, NET.core.alias, "core", "postgres.internal"]) {
    let resolved = true;
    try {
      await resolve(name, { family: 4 });
    } catch {
      resolved = false;
    }
    expect(!resolved, "resolves:" + name);
  }
  // TEST-NET-1 (RFC 5737) is never routed: this proves there is no way out without contacting anyone.
  expect(!await reach("192.0.2.1", 443), "egress");
}
function reachable(host, port) {
  return new Promise(resolve => {
    const socket = connect({ host, port, timeout: 2000 });
    const done = value => { socket.destroy(); resolve(value); };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.once("timeout", () => done(false));
  });
}

export async function checkBoundary(send, bearers) {
  const init = rpc(1, "initialize", { protocolVersion: VERSION, capabilities: {}, clientInfo: { name: "h", version: "1" } });
  expect((await send({ headers: { ...headersFor(bearers.dot), origin: "https://example.invalid" }, body: init })).status === 403, "origin");
  expect((await send({ method: "GET", headers: headersFor(bearers.dot) })).status === 405, "get");
  expect((await send({ path: "/admin", headers: headersFor(bearers.dot), body: init })).status === 404, "path");
  expect((await send({ headers: headersFor("syn-seat_" + "A".repeat(43)), body: init })).status === 401, "synthetic_bearer");
  expect((await send({ headers: { ...headersFor(bearers.dot), cookie: "a=b" }, body: init })).status === 400, "cookie");
}

/** Without package A every seat is refused: nothing reaches a gate. */
export async function checkUnwired(send, bearers) {
  const init = rpc(1, "initialize", { protocolVersion: VERSION, capabilities: {}, clientInfo: { name: "h", version: "1" } });
  for (const seat of SEATS) expect((await send({ headers: headersFor(bearers[seat]), body: init })).status === 401, "unwired:" + seat);
}

/** Three seats across the protocol lifecycle through the gateway and the core gate. */
export async function checkThreeSeats(send, bearers) {
  const seats = {};
  for (const seat of SEATS) {
    seats[seat] = await openSeat(send, bearers[seat]);
    expect((await seats[seat].list()).length === 5, "tools:" + seat);
  }
  const { dot, claude, grok } = seats;
  expect(!(await dot.call("office_task_write", createdFor("smoke-claude", "claude"))).error, "create:claude");
  expect(!(await dot.call("office_task_write", createdFor("smoke-grok", "grok"))).error, "create:grok");
  expect(!(await claude.call("office_task_read", { taskId: "smoke-claude" })).error, "own:claude");
  expect(!(await grok.call("office_task_read", { taskId: "smoke-grok" })).error, "own:grok");
  expect((await claude.call("office_task_read", { taskId: "smoke-grok" })).value.code === "E_FORBIDDEN", "cross:claude");
  expect((await grok.call("office_task_read", { taskId: "smoke-claude" })).value.code === "E_FORBIDDEN", "cross:grok");
  const first = await claude.call("office_task_write", acknowledged("smoke-claude"));
  expect(!first.error, "ack");
  // Replay of the same event returns the same result; the same ID with other content is refused.
  const replay = await claude.call("office_task_write", acknowledged("smoke-claude"));
  expect(JSON.stringify(replay.value) === JSON.stringify(first.value), "replay");
  const divergent = await claude.call("office_task_write", { ...acknowledged("smoke-claude"), payload: { note: "other" } });
  expect(divergent.error, "divergent");
  const page = await claude.call("office_inbox_read", { cursor: null, limit: 10 });
  expect(!page.error && page.value.items.length >= 1, "inbox");
  expect(!(await claude.call("office_inbox_ack", { ackCursor: page.value.items.at(-1).ackCursor })).error, "inbox_ack");
  expect((await grok.call("office_inbox_ack", { ackCursor: page.value.items.at(-1).ackCursor })).error, "cursor_cross");
  expect((await claude.call("office_task_read", { taskId: "smoke-claude", roomId: "room-test-other" })).value.code ===
    "E_INVALID_REQUEST", "room_field");
  return seats;
}

export async function checkKillSwitch(send, bearers, { control = PATHS.control, wired }) {
  const kill = join(control, "kill");
  await writeFile(kill, "");
  try {
    const init = rpc(1, "initialize", { protocolVersion: VERSION, capabilities: {}, clientInfo: { name: "h", version: "1" } });
    expect((await send({ headers: headersFor(bearers.dot), body: init })).status === 503, "killed");
  } finally {
    await rm(kill, { force: true });
  }
  const init = rpc(1, "initialize", { protocolVersion: VERSION, capabilities: {}, clientInfo: { name: "h", version: "1" } });
  expect((await send({ headers: headersFor(bearers.dot), body: init })).status === (wired ? 200 : 401), "revived");
}

export async function runHarness({ say, adapter, send = httpSender(), paths = PATHS }) {
  const bearers = JSON.parse(await readWhenReady(paths.seatHandoff, { waitMs: WAIT_MS }));
  expect(SEATS.every(seat => /^aot_[A-Za-z0-9_-]{43}$/.test(bearers[seat] ?? "")), "bearers");
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    try {
      // A request with no credential: the gateway is up when it answers 401.
      if ((await send({ headers: { "content-type": "application/json" }, body: "{}" })).status === 401) break;
    } catch {}
    if (Date.now() >= deadline) fail("gateway_ready");
    await delay(200);
  }
  await checkIsolation();
  say("seat_topology_isolated");
  await checkBoundary(send, bearers);
  say("seat_topology_gateway_boundary");
  if (adapter.wired) {
    await checkThreeSeats(send, bearers);
    say("seat_topology_three_seats_verified");
  } else {
    await checkUnwired(send, bearers);
    say("seat_topology_gateway_unwired_fail_closed");
  }
  await checkKillSwitch(send, bearers, { control: paths.control, wired: adapter.wired });
  say("seat_topology_kill_switch");
  say("seat_topology_smoke_passed");
}
