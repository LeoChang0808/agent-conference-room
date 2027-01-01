// N7-A4: the three seats' meeting through the real-provider connector edge: the edge process (real config, no
// injected gate) reaches core's meeting path only over core's edge link socket, signed with the edge link key, and
// core's handler (A2's, a second instance with the edge identity) decides room, chair, seat and authority again over
// the real N7 core. Core's meetings here run over an in-memory transaction, with the room's own P1 gate and its
// internal all-seat authority snapshot. No database, TCP port or network; fictional bearers, keys, client and text.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, chown, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { OfficeAuthError } from "../../cloudflare-room/src/office-auth-fixture.mjs";
import { newEdgeLinkKeyText } from "../../cloudflare-room/src/office-edge-link-key.mjs";
import { GATEWAY_PROTOCOL_VERSIONS } from "../../cloudflare-room/src/office-mcp-gateway.mjs";
import { createOfficeMcpEventsRuntime } from "../../cloudflare-room/src/office-mcp-events-runtime.mjs";
import { createMemoryEventsBackend } from "../../cloudflare-room/src/office-mcp-events-store.mjs";
import { createSyntheticCallback } from "../../cloudflare-room/src/office-mcp-events-synthetic-callback.mjs";
import { DELIVERY_LIMITS } from "../../cloudflare-room/test/contracts/mcp-events-delivery-cases.mjs";
import { EVENT_LIMITS, TENANT, driver, seats, sleep } from "../../cloudflare-room/test/contracts/mcp-events-integration-world.mjs";
import { ROOM, setup, LIMITS } from "../../cloudflare-room/test/contracts/room-seat-authority-cases.mjs";
import { createRoomMeetingThreads } from "../../cloudflare-room/src/office-room-meeting-thread.mjs";
import { createSeatCredentialTaskGate } from "../../cloudflare-room/src/office-room-seat-credential.mjs";
import { created } from "../../cloudflare-room/test/contracts/mcp-events-integration-world.mjs";
import { edgeLinkPaths, edgeLinkSettings, startEdgeLink } from "../seat-test-runtime/edge-link.mjs";
import { loadEdgeConfig, startConnectorEdge } from "./edge.mjs";

const ROOT = process.getuid() === 0;
const EDGE_GID = ROOT ? 64532 : process.getgid();
const IDS = ROOT ? { uid: 0, gid: 0 } : { uid: process.getuid(), gid: 2147480000 };
if (ROOT && !process.getgroups().includes(EDGE_GID)) process.setgroups([...process.getgroups(), EDGE_GID]);
const HOST = "office-test.example.invalid";
const BINDING = { tenant: TENANT, officeId: ROOM.officeId, roomId: ROOM.roomId };
const REQUEST_ID = "11111111-1111-4111-8111-111111111111";
const MEETING_TOOLS = ["office_meeting_contribute", "office_meeting_decide", "office_meeting_open", "office_meeting_read"];
const realSleep = (ms, signal) => new Promise(resolve => {
  if (signal?.aborted) return resolve();
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});

/**
 * Core's strict meetings for this in-memory room: the real N7 core (authority-bound) over an in-memory transaction,
 * with the room's own P1 gate for inspection and its internal all-seat authority snapshot. Not the PostgreSQL adapter.
 */
function coreMeetings(room, now) {
  let data = new Map();
  const authority = createSeatCredentialTaskGate({ openStore: room.openStore, ...ROOM, now, limits: LIMITS, requestsPerMinute: 60,
    cursorTtlMs: 900000, enabled: true, profile: "test-seat", checkpoint: room.checkpoint, internalMeetingAuthority: true });
  let queue = Promise.resolve();
  const runInRoom = work => {
    const attempt = queue.then(async () => {
      const copy = new Map([...data].map(([key, value]) => [key, structuredClone(value)]));
      // As Dot's PostgreSQL adapter does: the snapshot authenticates the bearer this transaction inspected.
      let acting;
      const result = await work({ get: async key => structuredClone(copy.get(key)), put: async (key, value) => { copy.set(key, structuredClone(value)); },
        inspect: bearer => { acting = bearer; return room.gate.inspect(bearer); }, authority: () => authority.meetingAuthority(acting),
        requestOpen: async id => id === REQUEST_ID });
      data = copy;
      return result;
    });
    queue = attempt.catch(() => {});
    return attempt;
  };
  const threads = createRoomMeetingThreads({ runInRoom, ...ROOM, now, enabled: true, authorityRequired: true });
  return { threads, inspect: bearer => room.gate.inspect(bearer), data: () => data };
}

async function world({ events = false, coreMeeting = true, edgeMeeting = true, coreMeetingsOn = coreMeeting, coreDispatch = null, edgeDispatch = false } = {}) {
  const room = await setup(driver);
  const now = () => room.clock.value;
  const root = await mkdtemp(join(tmpdir(), "n5-edge-triage-"));
  await chmod(root, 0o755);
  const paths = edgeLinkPaths(join(root, "core"));
  await mkdir(paths.dir, { recursive: true });
  if (ROOT) await chown(paths.dir, 0, EDGE_GID);
  await chmod(paths.dir, 0o2710);
  const keyText = newEdgeLinkKeyText(BINDING);
  await mkdir(join(root, "core/secrets/edge-link"), { recursive: true, mode: 0o700 });
  await writeFile(paths.key, keyText, { mode: 0o600 });
  await mkdir(join(root, "core/secrets/link"), { recursive: true, mode: 0o700 });
  const linkSecret = join(root, "core/secrets/link/key.json");
  await writeFile(linkSecret, JSON.stringify({ keyId: "svc-seat-test-0a0b0c0d", secret: randomBytes(32).toString("base64url") }), { mode: 0o600 });
  const dirs = {};
  for (const name of ["s", "control", "key", "dotpair"]) { dirs[name] = join(root, "edge", name); await mkdir(dirs[name], { recursive: true, mode: 0o700 }); }
  await chmod(join(root, "edge"), 0o700);
  await writeFile(join(dirs.key, "key.json"), keyText, { mode: 0o600 });
  await writeFile(join(dirs.control, "run"), "");
  const env = { CONNECTOR_EDGE_ENABLED: "true", CONNECTOR_EDGE_PUBLIC_HOST: HOST, CONNECTOR_EDGE_SOCKET: join(dirs.s, "edge.sock"),
    CONNECTOR_EDGE_CONTROL: dirs.control, CONNECTOR_EDGE_CORE_SOCKET: paths.socket, CONNECTOR_EDGE_CORE_UID: String(IDS.uid),
    CONNECTOR_EDGE_CORE_GID: String(EDGE_GID), CONNECTOR_EDGE_CORE_VOLUME: "ai-office-edge-link-test-0a1b2c3d",
    CONNECTOR_EDGE_SERVICE_KEY: join(dirs.key, "key.json"), CONNECTOR_EDGE_DOT_OAUTH: "true", CONNECTOR_EDGE_DOT_CLIENT_ID: "aioffice-dot-fictional",
    CONNECTOR_EDGE_DOT_REDIRECT_URI: "https://chatgpt.com/aioffice-fictional-test-callback", CONNECTOR_EDGE_DOT_PAIRING: join(dirs.dotpair, "pairing.json"),
    CONNECTOR_EDGE_TENANT: BINDING.tenant, CONNECTOR_EDGE_OFFICE_ID: BINDING.officeId, CONNECTOR_EDGE_ROOM_ID: BINDING.roomId,
    ...(edgeMeeting ? { CONNECTOR_EDGE_MEETING: "true" } : {}),
    ...(edgeDispatch ? { CONNECTOR_EDGE_MEETING_DISPATCH: "true", CONNECTOR_EDGE_TASK_TRIAGE: "true" } : {}) };
  const runtime = events ? (() => {
    const callback = createSyntheticCallback({ hosts: ["dot-callback.office-synthetic.net"] });
    return createOfficeMcpEventsRuntime({ enabled: true, killSwitch: () => false, tenant: TENANT, ...ROOM, openStore: room.openStore,
      checkpoint: room.checkpoint, eventsBackend: createMemoryEventsBackend(), sealingKey: randomBytes(32), transport: callback.transport,
      resolve: callback.resolve, limits: { events: EVENT_LIMITS, delivery: DELIVERY_LIMITS, batchSize: 10, intervalMs: 60000 }, now, sleep });
  })() : null;
  const meetings = coreMeetings(room, now);
  const core = await startEdgeLink({ settings: { gid: EDGE_GID, tenant: TENANT, ...(coreMeeting ? { meeting: true } : {}),
    ...(coreDispatch ? { meetingDispatch: true } : {}) }, paths,
    linkSocket: join(root, "core/link/core.sock"), linkSecret, room: ROOM, eventsTenant: events ? TENANT : null, openStore: room.openStore,
    checkpoint: room.checkpoint, eventsRoute: runtime?.route ?? null, meeting: coreMeeting ? { threads: meetings.threads, inspect: meetings.inspect, ...(coreDispatch ? { dispatch: coreDispatch } : {}) } : null,
    meetingLifecycle: coreMeetingsOn,
    killSwitch: () => false, now, sleep: realSleep, ids: IDS });
  const edge = await startConnectorEdge(loadEdgeConfig(env), { now });
  const bearer = await seats(room);
  bearer.grok = (await room.operator.issue({ seat: "grok", ttlMs: 86400000 })).bearer;
  return { room, bearer, meetings, socket: env.CONNECTOR_EDGE_SOCKET, core,
    cleanup: async () => { await edge.close(); await core.close(); await room.cleanup(); await rm(root, { recursive: true, force: true }); } };
}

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
  return { capabilities: JSON.parse(init.body).result.capabilities, rpc,
    tools: async () => (await rpc("tools/list", {})).result.tools.map(tool => tool.name).filter(name => MEETING_TOOLS.includes(name) || name === "office_meeting_dispatch").sort(),
    call: (name, args) => rpc("tools/call", { name, arguments: args }) };
}
const payload = reply => {
  if (!reply.result?.content) throw new Error("unexpected reply " + JSON.stringify(reply));
  return JSON.parse(reply.result.content[0].text);
};

const CONTENT = {
  proposal: seat => ({ text: seat + " proposes a fictional plan", evidence: "fictional evidence", uncertainty: "none known" }),
  review: seat => ({ reviews: ["dot", "claude", "grok"].filter(peer => peer !== seat).map(of => ({ of, text: seat + " on " + of })) }),
  revision: seat => ({ text: seat + " agrees", unresolved: [] }),
};
const acceptance = [{ id: "c1", check: "A fictional check", evidence: "A fictional note" }];
const DECISION = { requestId: REQUEST_ID, summary: "Each seat takes one part", evidence: ["dot", "claude", "grok"].map(seat => ({ seat, phase: "revision" })),
  workstreams: [{ id: "ws-build", owner: "claude", verifier: "grok", title: "Fictional build", acceptance },
    { id: "ws-fixture", owner: "dot", verifier: "claude", title: "Fictional fixture", acceptance, delegate: "codex" }] };
const failed = reply => Boolean(reply.error || reply.result?.isError || reply.httpStatus);

for (const events of [false, true]) {
  test(`core events ${events ? "on" : "off"}: one meeting from open to decision through the edge and the edge link`, async () => {
    const w = await world({ events });
    try {
      const dot = await open(w.socket, w.bearer.dot), claude = await open(w.socket, w.bearer.claude), grok = await open(w.socket, w.bearer.grok);
      assert.deepEqual(await dot.tools(), MEETING_TOOLS);
      assert.deepEqual(await claude.tools(), ["office_meeting_contribute", "office_meeting_read"], "open and decide are Dot's");
      assert.ok(failed(await claude.call("office_meeting_open", { requestId: REQUEST_ID, agenda: "Plan" })));
      const opened = payload(await dot.call("office_meeting_open", { requestId: REQUEST_ID, agenda: "Plan the fictional request" }));
      assert.deepEqual([opened.phase, opened.authorityStatus, opened.replayed], ["proposal", "current", false]);
      const seats = { dot, claude, grok };
      for (const phase of ["proposal", "review", "revision"]) for (const seat of ["claude", "grok", "dot"]) {
        const answer = payload(await seats[seat].call("office_meeting_contribute", { requestId: REQUEST_ID, phase, content: CONTENT[phase](seat) }));
        assert.equal(answer.authorityStatus, "current");
      }
      const decided = payload(await dot.call("office_meeting_decide", DECISION));
      assert.deepEqual([decided.decision.decidedBy, decided.replayed, decided.authorityStatus], ["dot", false, "current"]);
      const view = payload(await claude.call("office_meeting_read", { requestId: REQUEST_ID }));
      assert.equal(view.phase, "decided");
      assert.equal(JSON.stringify(view).match(/generation|epoch|grant|aot_/), null, "no pin, counter, grant or bearer crosses the link");
      assert.equal(w.meetings.data().get("meeting-thread:" + REQUEST_ID).phase, "decided", "core stored it");
    } finally { await w.cleanup(); }
  });
}

test("core decides again: a revoked seat is refused and the unfinished meeting goes stale; nothing is written", async () => {
  const w = await world();
  try {
    const dot = await open(w.socket, w.bearer.dot), claude = await open(w.socket, w.bearer.claude);
    payload(await dot.call("office_meeting_open", { requestId: REQUEST_ID, agenda: "Plan the fictional request" }));
    const before = JSON.stringify([...w.meetings.data()]);
    await w.room.operator.revoke({ seat: "grok" });
    assert.ok(failed(await claude.call("office_meeting_contribute", { requestId: REQUEST_ID, phase: "proposal", content: CONTENT.proposal("claude") })));
    assert.equal(JSON.stringify([...w.meetings.data()]), before);
    assert.equal(payload(await claude.call("office_meeting_read", { requestId: REQUEST_ID })).authorityStatus, "stale");
    await w.room.operator.revoke({ seat: "claude" });
    assert.equal((await claude.call("office_meeting_read", { requestId: REQUEST_ID })).httpStatus, 401);
  } finally { await w.cleanup(); }
});

test("both switches are needed: edge on with core off reaches no meeting; core on with edge off lists no tool", async () => {
  const coreOff = await world({ coreMeeting: false });
  try {
    assert.equal(coreOff.core.meeting, false);
    const dot = await open(coreOff.socket, coreOff.bearer.dot);
    assert.deepEqual(await dot.tools(), MEETING_TOOLS, "the edge lists them, but core has no meeting path on its edge link");
    assert.ok(failed(await dot.call("office_meeting_open", { requestId: REQUEST_ID, agenda: "Plan" })));
    assert.equal(coreOff.meetings.data().size, 0);
  } finally { await coreOff.cleanup(); }
  const edgeOff = await world({ edgeMeeting: false });
  try {
    const dot = await open(edgeOff.socket, edgeOff.bearer.dot);
    assert.deepEqual(await dot.tools(), []);
    assert.ok(failed(await dot.call("office_meeting_open", { requestId: REQUEST_ID, agenda: "Plan" })));
    assert.equal(edgeOff.meetings.data().size, 0);
  } finally { await edgeOff.cleanup(); }
});

test("switches: each absent or exactly true; the edge's needs the Dot client, core's needs the edge link and core's meetings", async () => {
  const base = { CONNECTOR_EDGE_ENABLED: "true", CONNECTOR_EDGE_PUBLIC_HOST: HOST, CONNECTOR_EDGE_SOCKET: "/run/e/edge.sock",
    CONNECTOR_EDGE_CONTROL: "/run/c", CONNECTOR_EDGE_CORE_SOCKET: "/run/l/core.sock", CONNECTOR_EDGE_CORE_UID: "999",
    CONNECTOR_EDGE_CORE_GID: "64532", CONNECTOR_EDGE_CORE_VOLUME: "ai-office-edge-link-test-0a1b2c3d", CONNECTOR_EDGE_SERVICE_KEY: "/run/k/key.json" };
  const dot = { CONNECTOR_EDGE_DOT_OAUTH: "true", CONNECTOR_EDGE_DOT_CLIENT_ID: "aioffice-dot-fictional",
    CONNECTOR_EDGE_DOT_REDIRECT_URI: "https://chatgpt.com/aioffice-fictional-test-callback", CONNECTOR_EDGE_DOT_PAIRING: "/run/p/pairing.json",
    CONNECTOR_EDGE_TENANT: TENANT, CONNECTOR_EDGE_OFFICE_ID: ROOM.officeId, CONNECTOR_EDGE_ROOM_ID: ROOM.roomId };
  assert.equal(loadEdgeConfig({ ...base, ...dot }).meeting, false, "off by default");
  assert.equal(loadEdgeConfig({ ...base, ...dot, CONNECTOR_EDGE_MEETING: "true" }).meeting, true);
  for (const value of ["TRUE", "1", "false", ""]) {
    assert.throws(() => loadEdgeConfig({ ...base, ...dot, CONNECTOR_EDGE_MEETING: value }), { reason: "meeting" }, value);
  }
  assert.throws(() => loadEdgeConfig({ ...base, CONNECTOR_EDGE_MEETING: "true" }), { reason: "meeting_dot" });
  const link = { AI_OFFICE_EDGE_LINK_ENABLED: "true", AI_OFFICE_EDGE_LINK_GID: "64532", AI_OFFICE_EDGE_LINK_TENANT: TENANT,
    AI_OFFICE_EDGE_LINK_VOLUME: "ai-office-edge-link-test-0a1b2c3d" };
  assert.equal(edgeLinkSettings(link).meeting, undefined, "off by default");
  assert.equal(edgeLinkSettings({ ...link, AI_OFFICE_MEETING: "true", AI_OFFICE_EDGE_LINK_MEETING: "true" }).meeting, true);
  assert.throws(() => edgeLinkSettings({ ...link, AI_OFFICE_EDGE_LINK_MEETING: "true" }), { code: "E_EDGE_LINK_MEETING" }, "needs core's meetings");
  for (const value of ["TRUE", "1", "false", ""]) {
    assert.throws(() => edgeLinkSettings({ ...link, AI_OFFICE_MEETING: "true", AI_OFFICE_EDGE_LINK_MEETING: value }), { code: "E_EDGE_LINK_MEETING" }, value);
  }
  assert.throws(() => edgeLinkSettings({ AI_OFFICE_MEETING: "true", AI_OFFICE_EDGE_LINK_MEETING: "true" }), { code: "E_EDGE_LINK_SETTINGS" }, "needs the edge link");
  const room = await setup(driver);
  const root = await mkdtemp(join(tmpdir(), "a4-edge-meeting-core-"));
  try {
    const common = { paths: edgeLinkPaths(join(root, "core")), linkSocket: join(root, "core/link/core.sock"), linkSecret: join(root, "none.json"),
      room: ROOM, openStore: room.openStore, checkpoint: room.checkpoint, killSwitch: () => false, now: () => room.clock.value, sleep: realSleep, ids: IDS };
    const meetings = coreMeetings(room, () => room.clock.value);
    await assert.rejects(startEdgeLink({ ...common, settings: { gid: EDGE_GID, tenant: TENANT, meeting: true } }), { code: "E_EDGE_LINK_MEETING" });
    await assert.rejects(startEdgeLink({ ...common, settings: { gid: EDGE_GID, tenant: TENANT }, meeting: { threads: meetings.threads,
      inspect: meetings.inspect } }), { code: "E_EDGE_LINK_MEETING" });
  } finally {
    await room.cleanup();
    await rm(root, { recursive: true, force: true });
  }
});

test("compose: both meeting switches are separate overrides; the plain files keep them off", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const json = path => JSON.parse(readFileSync(join(here, path), "utf8"));
  assert.deepEqual(json("../seat-test-runtime/compose.edge-link-meeting.json"),
    { services: { core: { environment: { AI_OFFICE_EDGE_LINK_MEETING: "true" } } } });
  assert.deepEqual(json("compose.connector-edge-meeting.json"), { services: { "connector-edge": { environment: { CONNECTOR_EDGE_MEETING: "true" } } } });
  const text = ["../seat-test-runtime/compose.json", "../seat-test-runtime/compose.edge-link.json", "../seat-test-runtime/compose.meeting.json",
    "compose.connector-edge.json", "compose.connector-edge-triage.json"].map(path => readFileSync(join(here, path), "utf8")).join("\n");
  assert.equal(text.includes("AI_OFFICE_EDGE_LINK_MEETING"), false);
  assert.equal(text.includes("CONNECTOR_EDGE_MEETING"), false);
});

// N7-A4 fix: core's meetings on means the edge link's seat gate keeps core's meeting-only lifecycle, whether or not the
// meeting tools are exposed on the edge. A linked v2 task is seeded directly in the room store (a stand-in for a task
// that N7-WORK's internal creation made; nothing here can create one).
const LINKED = `tr-${REQUEST_ID}-1`;
async function seedLinked(room) {
  await room.openStore({ ...ROOM, enabled: true, meetingTaskRecords: true }).transaction(async tx => {
    const old = await tx.get("task:t-old");
    await tx.put("task:" + LINKED, { ...old, taskId: LINKED, title: "Fictional linked task", schema: "ai-office.task.v2",
      meeting: { requestId: REQUEST_ID, workstreamId: "ws-build", ordinal: 1, decisionVersion: 11, verifier: "grok" }, verificationEventId: null });
  });
}
const code = reply => JSON.parse(reply.result.content[0].text).code;

for (const exposure of [false, true]) {
  test(`core meetings on, edge meeting tools ${exposure ? "on" : "off"}: the edge link's seat gate is core's meeting-only lifecycle`, async () => {
    const w = await world({ coreMeeting: exposure, edgeMeeting: exposure, coreMeetingsOn: true });
    try {
      // An older ordinary task, written before meetings (the room's plain gate), and one linked v2 task.
      const first = await w.room.gate.write(w.bearer.dot, created("t-old"));
      await seedLinked(w.room);
      const dot = await open(w.socket, w.bearer.dot), claude = await open(w.socket, w.bearer.claude);
      const fresh = await dot.call("office_task_write", created("t-fresh"));
      assert.equal(fresh.result?.isError, true);
      assert.equal(code(fresh), "E_MEETING_ONLY_CREATION", "a fresh ordinary task is refused");
      const replay = payload(await dot.call("office_task_write", created("t-old")));
      assert.deepEqual(replay, first, "the older task's exact replay answers as before");
      assert.equal(Object.keys(await w.room.records()).some(key => key.endsWith(":task:t-fresh")), false, "no task was stored");
      for (const seat of [dot, claude]) {
        const linked = payload(await seat.call("office_task_read", { taskId: LINKED }));
        assert.deepEqual([linked.schema, linked.meeting.workstreamId], ["ai-office.task.v2", "ws-build"], "a linked v2 task reads through the edge");
      }
      assert.equal(payload(await claude.call("office_task_read", { taskId: "t-old" })).schema, "ai-office.task.v1");
      assert.equal((await dot.tools()).includes("office_meeting_dispatch"), false, "no internal creation or dispatch is exposed");
    } finally { await w.cleanup(); }
  });
}

test("core meetings off: the edge link's seat gate is unchanged (fresh ordinary tasks as before)", async () => {
  const w = await world({ coreMeeting: false, edgeMeeting: false });
  try {
    const dot = await open(w.socket, w.bearer.dot);
    assert.equal(payload(await dot.call("office_task_write", created("t-fresh"))).event.type, "task.created");
  } finally { await w.cleanup(); }
});

test("startEdgeLink: the meeting path needs core's meeting lifecycle; the lifecycle is exactly true or false; roles passes meetingOn", async () => {
  const room = await setup(driver);
  const root = await mkdtemp(join(tmpdir(), "a4-edge-lifecycle-"));
  try {
    const common = { paths: edgeLinkPaths(join(root, "core")), linkSocket: join(root, "core/link/core.sock"), linkSecret: join(root, "none.json"),
      room: ROOM, openStore: room.openStore, checkpoint: room.checkpoint, killSwitch: () => false, now: () => room.clock.value, sleep: realSleep, ids: IDS };
    const meetings = coreMeetings(room, () => room.clock.value);
    const meeting = { threads: meetings.threads, inspect: meetings.inspect };
    await assert.rejects(startEdgeLink({ ...common, settings: { gid: EDGE_GID, tenant: TENANT, meeting: true }, meeting, meetingLifecycle: false }),
      { code: "E_EDGE_LINK_MEETING" });
    await assert.rejects(startEdgeLink({ ...common, settings: { gid: EDGE_GID, tenant: TENANT }, meetingLifecycle: "true" }), { code: "E_EDGE_LINK_MEETING" });
    const { createEdgeLinkHandler } = await import("../seat-test-runtime/edge-link.mjs");
    assert.throws(() => createEdgeLinkHandler({ identity: { keyId: "k", verify: () => false }, killSwitch: () => false, openStore: room.openStore,
      checkpoint: room.checkpoint, room: ROOM, now: common.now, sleep: realSleep, meetingLifecycle: 1 }), TypeError);
  } finally {
    await room.cleanup();
    await rm(root, { recursive: true, force: true });
  }
  const roles = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../seat-test-runtime/roles.mjs"), "utf8");
  assert.match(roles, /meetingLifecycle: meetingOn,/);
  assert.match(roles, /startCoreEvents\(\{[^}]*meetingOn \}\)/, "Dot's events flag stays");
});

// N7-A4 part 2: Dot's dispatch through the edge. Core's dispatch here is a stand-in with A3's interface
// ({ scope, dispatch(bearer, input) }) in place of createPgMeetingDispatch (PostgreSQL, N3's decide function), so this
// shows the forwarding and the checks around it; the dispatcher itself is C4/C5/A3's, tested there.
const DISPATCH_TASKS = DECISION.workstreams.map(({ id, owner, verifier, title, acceptance }) =>
  ({ workstreamId: id, assignee: owner, verifier, title, acceptance }));
function standInDispatch({ scope = ROOM, leak = false } = {}) {
  const calls = [], at = { room: null };
  let done = false;
  return { calls, at, dispatch: { scope, dispatch: async (bearer, input) => {
    calls.push({ seat: (await at.room.gate.inspect(bearer)).seat, input: structuredClone(input) });
    const replayed = done;
    done = true;
    return { status: "dispatched", requestId: input.requestId, decidedAt: 1893456000000, replayed, ...(leak ? { grantRef: "grant-seat-dot-g2" } : {}),
      tasks: input.tasks.map((task, index) => ({ taskId: `tr-${input.requestId}-${index + 1}`, ordinal: index + 1, workstreamId: task.workstreamId,
        assignee: task.assignee, verifier: task.verifier })) };
  } } };
}

async function dispatchWorld(options, stand = standInDispatch()) {
  const w = await world({ coreDispatch: stand.dispatch, edgeDispatch: true, ...options });
  stand.at.room = w.room;
  return { w, stand };
}
const DISPATCH = { requestId: REQUEST_ID, tasks: DISPATCH_TASKS };
const ALL_TOOLS = ["office_meeting_contribute", "office_meeting_decide", "office_meeting_dispatch", "office_meeting_open", "office_meeting_read"];

test("dispatch: Dot's office_meeting_dispatch reaches core's dispatch over the edge link; replay passes through; Dot only", async () => {
  const { w, stand } = await dispatchWorld({});
  try {
    const dot = await open(w.socket, w.bearer.dot), claude = await open(w.socket, w.bearer.claude);
    assert.deepEqual(await dot.tools(), ALL_TOOLS);
    assert.deepEqual(await claude.tools(), ["office_meeting_contribute", "office_meeting_read"], "dispatch is Dot's");
    const first = payload(await dot.call("office_meeting_dispatch", DISPATCH));
    assert.deepEqual([first.status, first.replayed, first.tasks.map(task => task.taskId)], ["dispatched", false, [`tr-${REQUEST_ID}-1`, `tr-${REQUEST_ID}-2`]]);
    assert.deepEqual(stand.calls, [{ seat: "dot", input: DISPATCH }], "core's dispatch got Dot's bearer and the exact input");
    assert.equal(payload(await dot.call("office_meeting_dispatch", DISPATCH)).replayed, true);
    assert.ok(failed(await claude.call("office_meeting_dispatch", DISPATCH)));
    assert.ok(failed(await dot.call("office_meeting_dispatch", { ...DISPATCH, taskIds: ["tr-x"] })), "no extra argument");
    assert.ok(failed(await dot.call("office_meeting_dispatch", { ...DISPATCH, tasks: [{ ...DISPATCH_TASKS[0], ordinal: 1 }] })));
    assert.equal(stand.calls.length, 2, "only Dot's two exact calls reached core's dispatch");
  } finally { await w.cleanup(); }
});

test("dispatch: core's answer allowlist holds on the edge link (an extra field refuses the answer)", async () => {
  const { w, stand } = await dispatchWorld({}, standInDispatch({ leak: true }));
  try {
    const reply = await (await open(w.socket, w.bearer.dot)).call("office_meeting_dispatch", DISPATCH);
    assert.ok(failed(reply));
    assert.equal(JSON.stringify(reply).includes("grant"), false);
    assert.equal(stand.calls.length, 1);
  } finally { await w.cleanup(); }
});

test("dispatch: both switches are needed; core without its dispatch answers E_FEATURE_DISABLED; edge off lists no tool", async () => {
  const stand = standInDispatch();
  const coreOff = await world({ edgeDispatch: true });
  try {
    const dot = await open(coreOff.socket, coreOff.bearer.dot);
    assert.deepEqual(await dot.tools(), ALL_TOOLS);
    const reply = await dot.call("office_meeting_dispatch", DISPATCH);
    assert.equal(code(reply), "E_FEATURE_DISABLED");
  } finally { await coreOff.cleanup(); }
  const edgeOff = await world({ coreDispatch: stand.dispatch });
  stand.at.room = edgeOff.room;
  try {
    const dot = await open(edgeOff.socket, edgeOff.bearer.dot);
    assert.deepEqual(await dot.tools(), MEETING_TOOLS);
    assert.ok(failed(await dot.call("office_meeting_dispatch", DISPATCH)));
    assert.equal(stand.calls.length, 0);
  } finally { await edgeOff.cleanup(); }
});

test("dispatch switches: each absent or exactly true; the edge's needs its meeting and triage tools; core's needs its edge meeting and core's dispatch", async () => {
  const base = { CONNECTOR_EDGE_ENABLED: "true", CONNECTOR_EDGE_PUBLIC_HOST: HOST, CONNECTOR_EDGE_SOCKET: "/run/e/edge.sock",
    CONNECTOR_EDGE_CONTROL: "/run/c", CONNECTOR_EDGE_CORE_SOCKET: "/run/l/core.sock", CONNECTOR_EDGE_CORE_UID: "999",
    CONNECTOR_EDGE_CORE_GID: "64532", CONNECTOR_EDGE_CORE_VOLUME: "ai-office-edge-link-test-0a1b2c3d", CONNECTOR_EDGE_SERVICE_KEY: "/run/k/key.json",
    CONNECTOR_EDGE_DOT_OAUTH: "true", CONNECTOR_EDGE_DOT_CLIENT_ID: "aioffice-dot-fictional",
    CONNECTOR_EDGE_DOT_REDIRECT_URI: "https://chatgpt.com/aioffice-fictional-test-callback", CONNECTOR_EDGE_DOT_PAIRING: "/run/p/pairing.json",
    CONNECTOR_EDGE_TENANT: TENANT, CONNECTOR_EDGE_OFFICE_ID: ROOM.officeId, CONNECTOR_EDGE_ROOM_ID: ROOM.roomId };
  const both = { CONNECTOR_EDGE_MEETING: "true", CONNECTOR_EDGE_TASK_TRIAGE: "true" };
  assert.equal(loadEdgeConfig({ ...base, ...both }).meetingDispatch, false, "off by default");
  assert.equal(loadEdgeConfig({ ...base, ...both, CONNECTOR_EDGE_MEETING_DISPATCH: "true" }).meetingDispatch, true);
  for (const value of ["TRUE", "1", "false", ""]) {
    assert.throws(() => loadEdgeConfig({ ...base, ...both, CONNECTOR_EDGE_MEETING_DISPATCH: value }), { reason: "meeting_dispatch" }, value);
  }
  for (const missing of ["CONNECTOR_EDGE_MEETING", "CONNECTOR_EDGE_TASK_TRIAGE"]) {
    const env = { ...base, ...both, CONNECTOR_EDGE_MEETING_DISPATCH: "true" };
    delete env[missing];
    assert.throws(() => loadEdgeConfig(env), { reason: "meeting_dispatch" }, missing);
  }
  const link = { AI_OFFICE_EDGE_LINK_ENABLED: "true", AI_OFFICE_EDGE_LINK_GID: "64532", AI_OFFICE_EDGE_LINK_TENANT: TENANT,
    AI_OFFICE_EDGE_LINK_VOLUME: "ai-office-edge-link-test-0a1b2c3d", AI_OFFICE_MEETING: "true", AI_OFFICE_EDGE_LINK_MEETING: "true" };
  assert.equal(edgeLinkSettings(link).meetingDispatch, undefined, "off by default");
  const on = { ...link, AI_OFFICE_MEETING_DISPATCH: "true", AI_OFFICE_EDGE_LINK_MEETING_DISPATCH: "true" };
  assert.equal(edgeLinkSettings(on).meetingDispatch, true);
  for (const value of ["TRUE", "1", "false", ""]) {
    assert.throws(() => edgeLinkSettings({ ...on, AI_OFFICE_EDGE_LINK_MEETING_DISPATCH: value }), { code: "E_EDGE_LINK_MEETING" }, value);
  }
  for (const missing of ["AI_OFFICE_EDGE_LINK_MEETING", "AI_OFFICE_MEETING_DISPATCH"]) {
    const env = { ...on };
    delete env[missing];
    assert.throws(() => edgeLinkSettings(env), { code: "E_EDGE_LINK_MEETING" }, missing);
  }
  assert.throws(() => edgeLinkSettings({ AI_OFFICE_EDGE_LINK_MEETING_DISPATCH: "true" }), { code: "E_EDGE_LINK_SETTINGS" }, "needs the edge link");
  const room = await setup(driver);
  const root = await mkdtemp(join(tmpdir(), "a4-edge-dispatch-core-"));
  try {
    const common = { paths: edgeLinkPaths(join(root, "core")), linkSocket: join(root, "core/link/core.sock"), linkSecret: join(root, "none.json"),
      room: ROOM, openStore: room.openStore, checkpoint: room.checkpoint, killSwitch: () => false, now: () => room.clock.value, sleep: realSleep, ids: IDS,
      meetingLifecycle: true };
    const meetings = coreMeetings(room, () => room.clock.value);
    const meeting = { threads: meetings.threads, inspect: meetings.inspect };
    const stand = standInDispatch();
    const settings = { gid: EDGE_GID, tenant: TENANT, meeting: true };
    await assert.rejects(startEdgeLink({ ...common, settings: { ...settings, meetingDispatch: true }, meeting }), { code: "E_EDGE_LINK_MEETING" });
    await assert.rejects(startEdgeLink({ ...common, settings, meeting: { ...meeting, dispatch: stand.dispatch } }), { code: "E_EDGE_LINK_MEETING" });
    const { createEdgeLinkHandler } = await import("../seat-test-runtime/edge-link.mjs");
    const other = standInDispatch({ scope: { ...ROOM, roomId: "room-test-other" } });
    assert.throws(() => createEdgeLinkHandler({ identity: { keyId: "k", verify: () => false }, killSwitch: () => false, openStore: room.openStore,
      checkpoint: room.checkpoint, room: ROOM, now: common.now, sleep: realSleep, meetingLifecycle: true,
      meeting: { ...meeting, dispatch: other.dispatch } }), TypeError, "only core's own room's dispatch");
  } finally {
    await room.cleanup();
    await rm(root, { recursive: true, force: true });
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const json = path => JSON.parse(readFileSync(join(here, path), "utf8"));
  assert.deepEqual(json("../seat-test-runtime/compose.edge-link-meeting-dispatch.json"),
    { services: { core: { environment: { AI_OFFICE_EDGE_LINK_MEETING_DISPATCH: "true" } } } });
  assert.deepEqual(json("compose.connector-edge-meeting-dispatch.json"), { services: { "connector-edge": { environment: { CONNECTOR_EDGE_MEETING_DISPATCH: "true" } } } });
  const text = ["../seat-test-runtime/compose.json", "../seat-test-runtime/compose.edge-link.json", "../seat-test-runtime/compose.edge-link-meeting.json",
    "../seat-test-runtime/compose.meeting-dispatch.json", "compose.connector-edge.json", "compose.connector-edge-meeting.json"]
    .map(path => readFileSync(join(here, path), "utf8")).join("\n");
  assert.equal(text.includes("EDGE_LINK_MEETING_DISPATCH"), false);
  assert.equal(text.includes("CONNECTOR_EDGE_MEETING_DISPATCH"), false);
  const roles = readFileSync(join(here, "../seat-test-runtime/roles.mjs"), "utf8");
  assert.match(roles, /dispatch: edgeSettings\.meetingDispatch === true/);
});

test("core's edge meeting source builds A3's dispatch for its own room only when asked (nothing connects at build)", async () => {
  const { edgeLinkMeetingSource } = await import("../seat-test-runtime/edge-link-meeting.mjs");
  const pool = { connect: async () => { throw new Error("no connection at build"); } }, checkpoint = { read: async () => null };
  const plain = edgeLinkMeetingSource({ pool, room: ROOM, checkpoint, now: Date.now });
  assert.equal(Object.hasOwn(plain, "dispatch"), false);
  const withDispatch = edgeLinkMeetingSource({ pool, room: ROOM, checkpoint, now: Date.now, dispatch: true });
  assert.deepEqual(withDispatch.dispatch.scope, ROOM);
  assert.equal(typeof withDispatch.dispatch.dispatch, "function");
  assert.throws(() => edgeLinkMeetingSource({ pool, room: ROOM, checkpoint, now: Date.now, dispatch: "true" }), TypeError);
});
