// Test-only probe for the Docker recovery script: runs on the edge network
// only and speaks to the gateway, with fixture bearers read from stdin (never
// env, files or arguments). Prints fixed markers; never a bearer or body.
import { GATEWAY } from "./layout.mjs";

const VERSION = "2025-11-25";
const fail = step => { throw Object.assign(new Error("E_PROBE"), { code: "E_PROBE", step }); };
const expect = (condition, step) => { if (!condition) fail(step); };
const write = (taskId, type, expectedVersion, eventId, payload) =>
  ({ schema: "ai-office.write.v1", synthetic: true, taskId, attempt: 1, eventId, expectedVersion, type, payload });
export const createdFor = (taskId, assignee) => write(taskId, "task.created", 0, "e0", { title: "Fictional Test task",
  assignee, acceptance: [{ id: "c1", check: "Test check", evidence: "Inline" }], dependsOn: [] });

export function fetchSender(base = `http://${GATEWAY.alias}:${GATEWAY.port}`) {
  return async ({ headers, body }) => {
    const response = await fetch(base + "/mcp", { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(20000) });
    return { status: response.status, headers: Object.fromEntries(response.headers), text: await response.text() };
  };
}
const rpc = (id, method, params) => JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
const headersFor = (bearer, session) => ({ authorization: "Bearer " + bearer, "content-type": "application/json",
  accept: "application/json, text/event-stream", ...(session ? { "mcp-session-id": session, "mcp-protocol-version": VERSION } : {}) });
const INIT = rpc(1, "initialize", { protocolVersion: VERSION, capabilities: {}, clientInfo: { name: "seat-runtime-probe", version: "1" } });

export async function initStatus(send, bearer) {
  return (await send({ headers: headersFor(bearer), body: INIT })).status;
}
async function open(send, bearer) {
  const init = await send({ headers: headersFor(bearer), body: INIT });
  expect(init.status === 200, "initialize:" + init.status);
  const session = init.headers["mcp-session-id"];
  expect((await send({ headers: headersFor(bearer, session), body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) }))
    .status === 202, "initialized");
  let id = 10;
  return async (name, args) => {
    const response = await send({ headers: headersFor(bearer, session), body: rpc(id++, "tools/call", { name, arguments: args }) });
    expect(response.status === 200, "call:" + name + ":" + response.status);
    const { result } = JSON.parse(response.text);
    return { error: result.isError === true, value: JSON.parse(result.content[0].text) };
  };
}

/**
 * Modes: "off" every seat is 503; "refused" every seat is 401; "flow <task>" Dot
 * creates <task> for Claude and <task>-g for Grok, each lead reads only its own;
 * "reads <task>" Claude still reads <task>.
 */
export async function probe(mode, task, bearers, send) {
  const seats = ["dot", "claude", "grok"];
  if (mode === "off" || mode === "refused") {
    const want = mode === "off" ? 503 : 401;
    for (const seat of seats) expect(await initStatus(send, bearers?.[seat] ?? "aot_" + "x".repeat(43)) === want, mode + ":" + seat);
    return;
  }
  expect(seats.every(seat => /^aot_[A-Za-z0-9_-]{43}$/.test(bearers?.[seat] ?? "")), "bearers");
  expect(/^[a-z][a-z0-9-]{0,30}$/.test(task ?? ""), "task");
  const claude = await open(send, bearers.claude);
  if (mode === "reads") {
    expect((await claude("office_task_read", { taskId: task })).value.taskId === task, "reads");
    return;
  }
  expect(mode === "flow", "mode");
  const dot = await open(send, bearers.dot), grok = await open(send, bearers.grok);
  expect(!(await dot("office_task_write", createdFor(task, "claude"))).error, "create");
  expect(!(await dot("office_task_write", createdFor(task + "-g", "grok"))).error, "create-g");
  expect((await claude("office_task_read", { taskId: task })).value.taskId === task, "own:claude");
  expect((await grok("office_task_read", { taskId: task + "-g" })).value.taskId === task + "-g", "own:grok");
  expect((await claude("office_task_read", { taskId: task + "-g" })).value.code === "E_FORBIDDEN", "cross:claude");
  expect((await grok("office_task_read", { taskId: task })).value.code === "E_FORBIDDEN", "cross:grok");
}

export async function readStdin(stream = process.stdin) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > 4096) fail("stdin");
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? JSON.parse(text) : null;
}
