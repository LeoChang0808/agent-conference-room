// N7-A2 offline fixture: the meeting protocol end to end, strict v2. Gate operations -> signed meeting link client -> a
// Unix socket in a temporary directory (no TCP port) -> core's meeting link handler -> the strict N7 core (unchanged,
// authority required) in one transaction of an in-memory room store, with the real P1 real-seat gate's inspect and its
// internal all-seat authority snapshot. The real PostgreSQL adapter is exercised in
// ops/seat-test-runtime/meeting-pg.integration.mjs. Fictional data only.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCoreSeatGateNodeListener } from "../src/office-core-seat-gate.mjs";
import { createEphemeralServiceIdentity } from "../src/office-core-service-identity.mjs";
import { createMeetingLinkClient, meetingGateOperations } from "../src/office-meeting-link-client.mjs";
import { createMeetingLinkHandler, MEETING_LINK_PATH, MEETING_OPERATIONS, projectMeetingResult } from "../src/office-meeting-link.mjs";
import { MEETING_TOOLS } from "../src/office-meeting-mcp.mjs";
import { createRoomMeetingThreads } from "../src/office-room-meeting-thread.mjs";
import { createSeatCredentialTaskGate, SEAT_SCOPES } from "../src/office-room-seat-credential.mjs";
import { driver } from "./contracts/mcp-events-integration-world.mjs";
import { LIMITS as TASK_LIMITS, ROOM, setup } from "./contracts/room-seat-authority-cases.mjs";

const LINK = "core.link.invalid";
const DAY = 86400000;
const REQUEST = "77777777-7777-4777-8777-777777777777";
const SECOND = "88888888-8888-4888-8888-888888888888";
const LEGACY = "99999999-9999-4999-8999-999999999999";
const DOT_TOKEN = "aot_" + "D".repeat(43), LEAD_TOKEN = "aot_" + "C".repeat(43);
const LIMITS = { maxBodyBytes: 65536, maxInFlight: 4, callTimeoutMs: 15000, clockSkewMs: 5000, maxNonces: 1000 };
const CLIENT_LIMITS = { timeoutMs: 15000, maxOutstanding: 4, maxResponseBytes: 262144 };
const realSleep = (ms, signal) => new Promise(resolve => {
  if (signal?.aborted) return resolve();
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});
const socketTransport = socketPath => (options, callback) => {
  const { hostname, port, ...rest } = options;
  return request({ ...rest, socketPath, agent: false, setHost: false }, callback);
};

async function serve(handler) {
  const directory = await mkdtemp(join(tmpdir(), "n7-link-"));
  const socketPath = join(directory, "core.sock");
  const server = createServer(createCoreSeatGateNodeListener(handler, { maxBodyBytes: 65536, bodyTimeoutMs: 2000 }));
  await new Promise((resolve, reject) => server.once("error", reject).listen(socketPath, resolve));
  return { socketPath, close: async () => {
    await new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections?.(); });
    await rm(directory, { recursive: true, force: true });
  } };
}

async function world({ enabled = true, pending = [REQUEST, SECOND, LEGACY] } = {}) {
  const room = await setup(driver);
  const now = () => room.clock.value;
  // The internal all-seat snapshot: opt-in on a real-seat gate, exactly as the PostgreSQL adapter builds it.
  const authorityGate = createSeatCredentialTaskGate({ openStore: room.openStore, ...ROOM, now, limits: TASK_LIMITS, requestsPerMinute: 60,
    cursorTtlMs: 900000, enabled: true, profile: "test-seat", checkpoint: room.checkpoint, internalMeetingAuthority: true });
  // The meeting records: one transaction at a time, discarded when the work throws.
  let data = new Map(), queue = Promise.resolve(), transactions = 0;
  const runInRoom = work => {
    transactions++;
    const attempt = queue.then(async () => {
      const copy = new Map([...data].map(([key, value]) => [key, structuredClone(value)]));
      let actor;
      const result = await work({ get: async key => structuredClone(copy.get(key)), put: async (key, value) => { copy.set(key, structuredClone(value)); },
        inspect: async bearer => { const seen = await room.gate.inspect(bearer); actor = bearer; return seen; },
        authority: () => authorityGate.meetingAuthority(actor), requestOpen: async id => pending.includes(id) });
      data = copy;
      return result;
    });
    queue = attempt.catch(() => {});
    return attempt;
  };
  const threads = createRoomMeetingThreads({ runInRoom, ...ROOM, now, enabled: true });
  // Only to write one historical v1 record for the "unbound" case; the handler never gets this instance.
  const legacy = createRoomMeetingThreads({ runInRoom, ...ROOM, now, enabled: true, authorityRequired: false });
  const identity = createEphemeralServiceIdentity();
  const switches = { kill: false };
  const log = [];
  const handler = createMeetingLinkHandler({ enabled, killSwitch: () => switches.kill, identity, allowedHost: LINK, limits: LIMITS, room: ROOM,
    threads, inspect: bearer => room.gate.inspect(bearer), now, sleep: realSleep, log: entry => log.push(entry) });
  const server = await serve(handler);
  const clientFor = (roomValue = ROOM) => createMeetingLinkClient({ enabled: true, baseUrl: "http://" + LINK, identity, limits: CLIENT_LIMITS,
    room: roomValue, now, transport: socketTransport(server.socketPath) });
  const client = clientFor();
  const gate = meetingGateOperations({ client, inspect: bearer => room.gate.inspect(bearer) });
  await room.operator.init();
  const bearer = {};
  for (const seat of ["dot", "claude", "grok"]) bearer[seat] = (await room.operator.issue({ seat, ttlMs: DAY })).bearer;
  return { room, handler, identity, switches, log, client, clientFor, gate, bearer, legacy, now, data: () => data,
    transactions: () => transactions,
    async close() {
      await server.close();
      await room.cleanup();
    } };
}
const code = promise => promise.then(() => "ok", error => error.code);
const proposal = seat => ({ text: `${seat}'s fictional proposal`, evidence: `${seat}'s fictional evidence`, uncertainty: `${seat}'s doubt` });
const review = seat => ({ reviews: ["dot", "claude", "grok"].filter(other => other !== seat).map(of => ({ of, text: `${seat} on ${of}` })) });
const revision = seat => ({ text: `${seat}'s revision`, unresolved: seat === "grok" ? ["Grok still prefers option B"] : [] });
const CONTENT = { proposal, review, revision };
const ws = (id, owner, verifier, extra = {}) => ({ id, owner, title: `Fictional ${id}`, verifier,
  acceptance: [{ id: "c1", check: "A fictional check", evidence: "A fictional evidence" }], ...extra });
const DECISION = { requestId: REQUEST, summary: "Claude drafts, Grok reviews the data, Dot's Codex builds the fixture",
  evidence: [{ seat: "dot", phase: "proposal" }, { seat: "claude", phase: "revision" }, { seat: "grok", phase: "review" }],
  workstreams: [ws("ws-1", "claude", "grok"), ws("ws-2", "grok", "claude"), ws("ws-3", "dot", "claude", { delegate: "codex" }),
    ws("ws-4", "dot", "grok")] }; // v2: a second Dot workstream, coordination only (no delegate), independently verified
/** A call as the gateway makes it: the gate operation (its own inspection, then the signed link). */
const op = (w, seat, operation, input, token = w.bearer[seat]) => w.gate[operation](token, input);
const meet = async (w, requestId = REQUEST, upTo = 3) => {
  await op(w, "dot", "meetingOpen", { requestId, agenda: "Plan the fictional launch" });
  for (const phase of ["proposal", "review", "revision"].slice(0, upTo)) {
    for (const seat of ["claude", "grok", "dot"]) await op(w, seat, "meetingContribute", { requestId, phase, content: CONTENT[phase](seat) });
  }
};

test("the whole meeting through the gate operations and the signed link, strict v2: every answer carries authorityStatus current", async () => {
  const w = await world();
  try {
    const opened = await op(w, "dot", "meetingOpen", { requestId: REQUEST, agenda: "Plan the fictional launch" });
    assert.deepEqual([opened.phase, opened.chair, opened.authorityStatus, opened.replayed], ["proposal", "dot", "current", false]);
    for (const phase of ["proposal", "review", "revision"]) {
      for (const seat of ["claude", "grok", "dot"]) {
        const done = await op(w, seat, "meetingContribute", { requestId: REQUEST, phase, content: CONTENT[phase](seat) });
        assert.equal(done.authorityStatus, "current");
        if (seat === "claude") {
          // Mid-phase, nobody sees Claude's contribution, Claude included: only who has submitted.
          const seenNow = await op(w, "claude", "meetingRead", { requestId: REQUEST });
          assert.equal(seenNow.contributions[phase], undefined);
          assert.deepEqual(seenNow.submitted, ["claude"]);
        }
      }
    }
    const replay = await op(w, "grok", "meetingContribute", { requestId: REQUEST, phase: "revision", content: revision("grok") });
    assert.deepEqual([replay.replayed, replay.authorityStatus], [true, "current"], "an identical resend replays");
    // The signed link cannot make a fresh, undispatchable four-workstream decision immutable.
    assert.equal(await code(op(w, "dot", "meetingDecide", DECISION)), "E_MEETING_PLAN_LIMIT");
    assert.equal((await op(w, "dot", "meetingRead", { requestId: REQUEST })).phase, "awaiting_decision");
    const corrected = { ...DECISION, workstreams: [DECISION.workstreams[0], ...DECISION.workstreams.slice(2)] };
    const decided = await op(w, "dot", "meetingDecide", corrected);
    assert.equal(decided.authorityStatus, "current");
    assert.deepEqual(decided.decision.workstreams.map(item => [item.owner, item.verifier, item.delegate ?? null]),
      [["claude", "grok", null], ["dot", "claude", "codex"], ["dot", "grok", null]]);
    assert.deepEqual(decided.decision.unresolved.find(item => item.seat === "grok").items, ["Grok still prefers option B"]);
    const read = await op(w, "grok", "meetingRead", { requestId: REQUEST });
    assert.equal(read.phase, "decided");
    assert.deepEqual(Object.keys(read.contributions), ["proposal", "review", "revision"]);
    // The stored record holds the pin; no answer ever does.
    assert.ok(w.data().get("meeting-thread:" + REQUEST).authority.generation >= 1);
    for (const answer of [opened, replay, decided, read]) assert.doesNotMatch(JSON.stringify(answer), /"(authority|generation|epochs?)"/);
    assert.ok(w.log.every(entry => Object.keys(entry).sort().join() === "operation,reason,request,status"), "core logs carry no secret");
    assert.ok(!JSON.stringify(w.log).includes("aot_"));
  } finally { await w.close(); }
});

test("exact room: a caller configured for another room is refused before any transaction", async () => {
  const w = await world();
  try {
    const before = w.transactions();
    const other = w.clientFor({ ...ROOM, roomId: "room-test-b" });
    assert.equal(await code(other.call("meetingOpen", { bearer: w.bearer.dot, seat: "dot", input: { requestId: REQUEST, agenda: "Plan" } })),
      "E_ROOM_MISMATCH");
    assert.equal(await code(w.clientFor({ ...ROOM, officeId: "office-test-b" }).call("meetingRead", { bearer: w.bearer.dot, seat: "dot",
      input: { requestId: REQUEST } })), "E_ROOM_MISMATCH");
    assert.equal(w.data().size, 0, "nothing written");
    assert.equal(w.transactions(), before, "no transaction was even started");
  } finally { await w.close(); }
});

test("exact seat: core's own gate must give the declared seat before any transaction; Dot alone opens and decides", async () => {
  const w = await world();
  try {
    const open = { requestId: REQUEST, agenda: "Plan" };
    const started = w.transactions();
    assert.equal(await code(w.client.call("meetingOpen", { bearer: w.bearer.claude, seat: "claude", input: open })), "E_FORBIDDEN");
    assert.equal(await code(w.client.call("meetingDecide", { bearer: w.bearer.grok, seat: "grok", input: DECISION })), "E_FORBIDDEN");
    assert.equal(await code(w.client.call("meetingOpen", { bearer: w.bearer.claude, seat: "dot", input: open })), "E_SEAT_MISMATCH",
      "a bearer of another seat than declared");
    assert.equal(await code(w.client.call("meetingRead", { bearer: w.bearer.grok, seat: "claude", input: { requestId: REQUEST } })),
      "E_SEAT_MISMATCH");
    assert.equal(w.transactions(), started, "refused before any meeting transaction");
    assert.equal(w.data().size, 0);
    await w.client.call("meetingOpen", { bearer: w.bearer.dot, seat: "dot", input: open });
    const before = structuredClone([...w.data()]);
    assert.equal(await code(w.client.call("meetingContribute", { bearer: w.bearer.grok, seat: "claude",
      input: { requestId: REQUEST, phase: "proposal", content: proposal("claude") } })), "E_SEAT_MISMATCH");
    assert.deepEqual([...w.data()], before, "a mixed-up bearer writes nothing");
    // A lead's call to open or decide through the gate operations is refused too (the gateway also never lists them).
    assert.equal(await code(op(w, "claude", "meetingDecide", DECISION)), "E_FORBIDDEN");
  } finally { await w.close(); }
});

test("exact phase: only the current phase is taken, no phase is skipped, and a decision waits for every contribution", async () => {
  const w = await world();
  try {
    await op(w, "dot", "meetingOpen", { requestId: REQUEST, agenda: "Plan" });
    assert.equal(await code(op(w, "claude", "meetingContribute", { requestId: REQUEST, phase: "review", content: review("claude") })), "E_WRONG_PHASE");
    assert.equal(await code(op(w, "dot", "meetingDecide", DECISION)), "E_WRONG_PHASE");
    await op(w, "claude", "meetingContribute", { requestId: REQUEST, phase: "proposal", content: proposal("claude") });
    assert.equal(await code(op(w, "claude", "meetingContribute", { requestId: REQUEST, phase: "proposal",
      content: { ...proposal("claude"), text: "Changed my mind" } })), "E_ALREADY_SUBMITTED");
  } finally { await w.close(); }
});

test("epoch and authority: a reissued or revoked seat makes the whole unfinished meeting stale, read-only for every seat", async () => {
  const w = await world();
  try {
    await meet(w, REQUEST, 1);
    const old = w.bearer.claude;
    const fresh = (await w.room.operator.issue({ seat: "claude", ttlMs: DAY })).bearer; // the next epoch of Claude's credential
    assert.equal(await code(w.client.call("meetingRead", { bearer: old, seat: "claude", input: { requestId: REQUEST } })), "E_UNAUTHENTICATED");
    const stale = await w.client.call("meetingRead", { bearer: fresh, seat: "claude", input: { requestId: REQUEST } });
    assert.equal(stale.authorityStatus, "stale", "the pin names Claude's previous epoch");
    const before = structuredClone([...w.data()]);
    // Even Dot, valid throughout, can add nothing: every new contribution and the decision need the current pin.
    assert.equal(await code(op(w, "dot", "meetingContribute", { requestId: REQUEST, phase: "review", content: review("dot") })),
      "E_MEETING_AUTHORITY_STALE");
    assert.equal(await code(w.client.call("meetingContribute", { bearer: fresh, seat: "claude",
      input: { requestId: REQUEST, phase: "review", content: review("claude") } })), "E_MEETING_AUTHORITY_STALE");
    assert.deepEqual([...w.data()], before, "nothing written");
    // An exact replay is historical: it returns, marked stale, and changes nothing.
    const again = await w.client.call("meetingContribute", { bearer: fresh, seat: "claude",
      input: { requestId: REQUEST, phase: "proposal", content: proposal("claude") } });
    assert.deepEqual([again.replayed, again.authorityStatus], [true, "stale"]);
    assert.equal(await code(w.client.call("meetingContribute", { bearer: fresh, seat: "claude",
      input: { requestId: REQUEST, phase: "proposal", content: { ...proposal("claude"), text: "A second try" } } })), "E_ALREADY_SUBMITTED");
    // A new meeting, on another pending request, pins the current epochs and proceeds.
    w.bearer.claude = fresh;
    assert.equal((await op(w, "dot", "meetingOpen", { requestId: SECOND, agenda: "Restart" })).authorityStatus, "current");
    await w.room.operator.revoke({ seat: "grok" });
    assert.equal(await code(op(w, "grok", "meetingRead", { requestId: SECOND })), "E_UNAUTHENTICATED");
    assert.equal((await op(w, "dot", "meetingRead", { requestId: SECOND })).authorityStatus, "stale", "a revoked seat invalidates it");
    assert.equal(await code(op(w, "claude", "meetingContribute", { requestId: SECOND, phase: "proposal", content: proposal("claude") })),
      "E_MEETING_AUTHORITY_STALE");
    assert.equal(await code(op(w, "dot", "meetingOpen", { requestId: LEGACY, agenda: "Plan" })), "E_MEETING_AUTHORITY_STALE",
      "no meeting opens while a seat is not live");
  } finally { await w.close(); }
});

test("unbound: a historical v1 record reads as unbound and accepts nothing new through the link", async () => {
  const w = await world();
  try {
    await w.legacy.open(w.bearer.dot, { requestId: LEGACY, agenda: "An old-style meeting" });
    const read = await op(w, "grok", "meetingRead", { requestId: LEGACY });
    assert.equal(read.authorityStatus, "unbound");
    const before = structuredClone([...w.data()]);
    assert.equal(await code(op(w, "claude", "meetingContribute", { requestId: LEGACY, phase: "proposal", content: proposal("claude") })),
      "E_MEETING_AUTHORITY_UNBOUND");
    const replay = await op(w, "dot", "meetingOpen", { requestId: LEGACY, agenda: "An old-style meeting" });
    assert.deepEqual([replay.replayed, replay.authorityStatus], [true, "unbound"]);
    assert.deepEqual([...w.data()], before);
  } finally { await w.close(); }
});

test("the link takes only signed, exact requests; off and kill switch refuse", async () => {
  const w = await world();
  try {
    const body = payload => Buffer.from(JSON.stringify(payload));
    const ok = { operation: "meetingRead", bearer: w.bearer.dot, seat: "dot", room: ROOM, input: { requestId: REQUEST } };
    const signed = (payload, { identity = w.identity, time = w.room.clock.value, nonce = randomBytes(16).toString("hex"), headers = {},
      path = MEETING_LINK_PATH, raw } = {}) => {
      const bytes = raw ?? body(payload);
      return { method: "POST", path, body: bytes, headers: { host: LINK, "content-type": "application/json",
        "x-office-service-key": identity.keyId, "x-office-service-time": String(time), "x-office-service-nonce": nonce,
        "x-office-service-signature": identity.sign({ method: "POST", path, time, nonce, body: bytes }), ...headers } };
    };
    const first = signed(ok);
    assert.equal((await w.handler.handle(first)).status, 200);
    for (const [requestValue, status, why] of [
      [first, 401, "replayed nonce"],
      [signed(ok, { identity: createEphemeralServiceIdentity() }), 401, "another key"],
      [signed(ok, { time: w.room.clock.value - 60000 }), 401, "stale"],
      [signed(ok, { headers: { host: "elsewhere.invalid" } }), 400, "host"],
      [signed(ok, { headers: { "x-forwarded-for": "1.2.3.4" } }), 400, "extra header"],
      [signed({ ...ok, tenant: "tenant-company-b" }), 400, "a tenant field"],
      [signed({ ...ok, seat: "codex" }), 400, "not a seat"],
      [signed({ ...ok, operation: "meetingSkip" }), 400, "unknown operation"],
      [signed({ ...ok, room: { ...ROOM, environment: "production" } }), 400, "not a Test room"],
      [signed(null, { raw: Buffer.from("not json") }), 400, "json"],
      [signed(ok, { path: "/internal/seat-gate/v1" }), 404, "path"],
    ]) assert.equal((await w.handler.handle(requestValue)).status, status, why);
    w.switches.kill = true;
    assert.equal((await w.handler.handle(signed(ok))).status, 503);
    w.switches.kill = false;
    const never = async () => { throw new Error("never"); };
    const off = createMeetingLinkHandler({ killSwitch: () => false, identity: w.identity, allowedHost: LINK, limits: LIMITS, room: ROOM,
      threads: { open: never, read: never, contribute: never, decide: never }, inspect: never, now: () => w.room.clock.value, sleep: realSleep });
    assert.equal((await off.handle(signed(ok))).status, 503, "default off");
    const clientOff = createMeetingLinkClient({ baseUrl: "http://" + LINK, identity: w.identity, limits: CLIENT_LIMITS, room: ROOM,
      transport: () => { throw new Error("never dialed"); } });
    assert.equal(await code(clientOff.call("meetingRead", { bearer: w.bearer.dot, seat: "dot", input: { requestId: REQUEST } })), "E_FEATURE_DISABLED");
    const strict = createMeetingLinkClient({ enabled: true, baseUrl: "http://" + LINK, identity: w.identity, limits: CLIENT_LIMITS, room: ROOM,
      transport: () => { throw new Error("never dialed"); } });
    for (const [operation, options] of [["meetingRead", { bearer: w.bearer.dot, seat: "codex", input: { requestId: REQUEST } }],
      ["meetingRead", { bearer: "Bearer x", seat: "dot", input: { requestId: REQUEST } }],
      ["meetingSkip", { bearer: w.bearer.dot, seat: "dot", input: {} }],
      ["meetingRead", { bearer: w.bearer.dot, seat: "dot", input: null }]]) {
      assert.equal(await code(strict.call(operation, options)), "E_INVALID_REQUEST", JSON.stringify([operation, options.seat]));
    }
  } finally { await w.close(); }
});

test("answers leave core only in their exact shape: no pin, epoch or counter, authorityStatus one of three; otherwise outcome unknown", async () => {
  const view = { requestId: REQUEST, agenda: "A", chair: "dot", phase: "proposal", version: 1, contributions: {}, submitted: [], decision: null };
  assert.ok(projectMeetingResult("meetingRead", { ...view, authorityStatus: "current" }));
  assert.ok(projectMeetingResult("meetingOpen", { ...view, replayed: false, authorityStatus: "unbound" }));
  for (const [operation, value] of [
    ["meetingRead", view],
    ["meetingRead", { ...view, authorityStatus: "trusted" }],
    ["meetingRead", { ...view, authorityStatus: "current", authority: { generation: 3, epochs: { dot: 1, claude: 1, grok: 1 } } }],
    ["meetingRead", { ...view, authorityStatus: "current", epochs: {} }],
    ["meetingRead", { ...view, authorityStatus: "current", submitted: ["codex"] }],
    ["meetingContribute", { phase: "review", version: 2, replayed: false, authorityStatus: "current", generation: 4 }],
    ["meetingDecide", { decision: null, version: 9, replayed: false, authorityStatus: "current" }],
    ["meetingSkip", { ...view, authorityStatus: "current" }],
  ]) assert.equal(projectMeetingResult(operation, value), null, JSON.stringify(value));
  // A core whose meetings answered with a pin: the handler withholds it (500); the client says only that the outcome is unknown.
  const room = await setup(driver);
  const identity = createEphemeralServiceIdentity();
  const leaky = async () => ({ phase: "review", version: 2, replayed: false, authorityStatus: "current", authority: { generation: 1 } });
  const handler = createMeetingLinkHandler({ enabled: true, killSwitch: () => false, identity, allowedHost: LINK, limits: LIMITS, room: ROOM,
    threads: { open: leaky, read: leaky, contribute: leaky, decide: leaky }, inspect: async () => ({ seat: "claude", scopes: [...SEAT_SCOPES] }),
    now: () => room.clock.value, sleep: realSleep });
  const server = await serve(handler);
  try {
    const client = createMeetingLinkClient({ enabled: true, baseUrl: "http://" + LINK, identity, limits: CLIENT_LIMITS, room: ROOM,
      now: () => room.clock.value, transport: socketTransport(server.socketPath) });
    const token = "aot_" + "A".repeat(43);
    assert.equal(await code(client.call("meetingContribute", { bearer: token, seat: "claude",
      input: { requestId: REQUEST, phase: "review", content: {} } })), "E_OUTCOME_UNKNOWN");
    assert.equal(await code(client.call("meetingRead", { bearer: token, seat: "claude", input: { requestId: REQUEST } })), "E_CORE_UNAVAILABLE");
    // The gateway's view of an unknown write outcome: its own E_GATE_TIMEOUT, which it answers as "Outcome unknown".
    const gate = meetingGateOperations({ client, inspect: async () => ({ seat: "claude", scopes: [...SEAT_SCOPES] }) });
    assert.equal(await code(gate.meetingContribute(token, { requestId: REQUEST, phase: "review", content: {} })), "E_GATE_TIMEOUT");
  } finally {
    await server.close();
    await room.cleanup();
  }
  // The client checks the shape too: a 200 answer carrying a pin is not accepted as a result.
  const raw = await serve({ handle: async () => ({ status: 200, headers: { "content-type": "application/json" },
    body: JSON.stringify({ result: { phase: "review", version: 2, replayed: false, authorityStatus: "current", epochs: { dot: 1 } } }) }) });
  try {
    const client = createMeetingLinkClient({ enabled: true, baseUrl: "http://" + LINK, identity, limits: CLIENT_LIMITS, room: ROOM,
      transport: socketTransport(raw.socketPath) });
    assert.equal(await code(client.call("meetingContribute", { bearer: "aot_" + "B".repeat(43), seat: "grok",
      input: { requestId: REQUEST, phase: "review", content: {} } })), "E_OUTCOME_UNKNOWN");
  } finally { await raw.close(); }
});

test("contract: existing scopes only, no seat or room argument, open and decide for Dot only", () => {
  assert.deepEqual(MEETING_TOOLS.map(item => item.name), ["office_meeting_open", "office_meeting_read", "office_meeting_contribute",
    "office_meeting_decide"]);
  for (const item of MEETING_TOOLS) {
    assert.ok(SEAT_SCOPES.includes(item.scope), item.name + " uses an existing scope");
    assert.equal(item.scope, MEETING_OPERATIONS[item.operation].scope);
    assert.equal(item.dotOnly, MEETING_OPERATIONS[item.operation].dotOnly);
    assert.doesNotMatch(JSON.stringify(Object.keys(item.schema.properties)), /seat|room|tenant|office|grant|bearer|session|authority|epoch/);
  }
  for (const args of [{ requestId: REQUEST, seat: "dot" }, { requestId: "not-a-uuid" }, {}]) {
    assert.equal(MEETING_TOOLS[1].check(args), false, JSON.stringify(args));
  }
});

test("N7-A3 dispatch over the link: Dot only, refused unless core switched it on, then core's dispatch alone answers in its exact shape", async () => {
  const room = await setup(driver);
  const identity = createEphemeralServiceIdentity();
  const never = async () => { throw new Error("never"); };
  const threads = { open: never, read: never, contribute: never, decide: never };
  const calls = [];
  const good = { status: "dispatched", requestId: REQUEST, decidedAt: 1767225600000, replayed: false,
    tasks: [{ taskId: `tr-${REQUEST}-1`, ordinal: 1, workstreamId: "ws-1", assignee: "claude", verifier: "grok" },
      { taskId: `tr-${REQUEST}-2`, ordinal: 2, workstreamId: "ws-2", assignee: "dot", verifier: "claude" }] };
  let answer = good;
  const dispatch = { scope: ROOM, dispatch: async (bearer, input) => { calls.push(input); return structuredClone(answer); } };
  const seats = { [DOT_TOKEN]: "dot", [LEAD_TOKEN]: "claude" };
  const inspect = async bearer => ({ seat: seats[bearer], scopes: [...SEAT_SCOPES] });
  const build = extra => createMeetingLinkHandler({ enabled: true, killSwitch: () => false, identity, allowedHost: LINK, limits: LIMITS, room: ROOM,
    threads, inspect, now: () => room.clock.value, sleep: realSleep, ...extra });
  const off = await serve(build({}));
  const on = await serve(build({ dispatch }));
  try {
    const clientOf = server => createMeetingLinkClient({ enabled: true, baseUrl: "http://" + LINK, identity, limits: CLIENT_LIMITS, room: ROOM,
      now: () => room.clock.value, transport: socketTransport(server.socketPath) });
    const input = { requestId: REQUEST, tasks: [{ workstreamId: "ws-1", assignee: "claude", verifier: "grok", title: "T",
      acceptance: [{ id: "c1", check: "C", evidence: "E" }] }] };
    assert.equal(await code(clientOf(off).call("meetingDispatch", { bearer: DOT_TOKEN, seat: "dot", input })), "E_FEATURE_DISABLED");
    const client = clientOf(on);
    assert.equal(await code(client.call("meetingDispatch", { bearer: LEAD_TOKEN, seat: "claude", input })), "E_FORBIDDEN");
    assert.equal(await code(client.call("meetingDispatch", { bearer: LEAD_TOKEN, seat: "dot", input })), "E_SEAT_MISMATCH");
    assert.equal(calls.length, 0, "nothing reached the dispatch");
    assert.deepEqual(await client.call("meetingDispatch", { bearer: DOT_TOKEN, seat: "dot", input }), good);
    assert.deepEqual(calls, [input], "the input reaches the dispatch unchanged");
    for (const leak of [{ ...good, authorityStatus: "current" }, { ...good, tasks: [{ ...good.tasks[0], grantRef: "grant-seat-x" }] },
      { ...good, tasks: [{ ...good.tasks[0], taskId: "tr-other-1" }] }, { ...good, tasks: [{ ...good.tasks[0], verifier: "claude" }] },
      { ...good, tasks: [good.tasks[1], good.tasks[0]] }, { ...good, decidedAt: "2027-01-01" }, { ...good, status: "accepted" }]) {
      answer = leak;
      assert.equal(await code(client.call("meetingDispatch", { bearer: DOT_TOKEN, seat: "dot", input })), "E_OUTCOME_UNKNOWN", JSON.stringify(leak));
    }
    assert.throws(() => build({ dispatch: { scope: { ...ROOM, roomId: "room-test-b" }, dispatch: never } }), TypeError, "another room's dispatch");
  } finally {
    await off.close();
    await on.close();
    await room.cleanup();
  }
});

test("N7-A3 deep allowlist: a pin, epoch or extra field anywhere in a meeting answer is refused, not passed on", () => {
  const entry = (seat, content) => ({ seat, at: 5, content });
  const decision = { summary: "S", evidence: [{ seat: "dot", phase: "revision" }], unresolved: [{ seat: "grok", items: ["Q"] }],
    decidedBy: "dot", decidedAt: 9, workstreams: [{ id: "ws-1", owner: "claude", title: "T", verifier: "grok",
      acceptance: [{ id: "c1", check: "C", evidence: "E" }] }, { id: "ws-2", owner: "dot", title: "B", verifier: "claude", delegate: "codex",
      acceptance: [{ id: "c1", check: "C", evidence: "E" }] }] };
  const view = { requestId: REQUEST, agenda: "A", chair: "dot", phase: "decided", version: 11, submitted: [], decision, authorityStatus: "stale",
    contributions: { proposal: { dot: entry("dot", { text: "t", evidence: "e", uncertainty: "u" }) },
      review: { claude: entry("claude", { reviews: [{ of: "dot", text: "r" }, { of: "grok", text: "r" }] }) },
      revision: { grok: entry("grok", { text: "t", unresolved: ["Q"] }) } } };
  assert.ok(projectMeetingResult("meetingRead", view));
  const variants = [
    v => { v.authority = { generation: 2, epochs: { dot: 1, claude: 1, grok: 1 } }; },
    v => { v.decision.authority = { generation: 2 }; },
    v => { v.decision.workstreams[0].epoch = 3; },
    v => { v.decision.workstreams[0].acceptance[0].grantRef = "grant-seat-x"; },
    v => { v.contributions.proposal.dot.content.epochs = {}; },
    v => { v.contributions.proposal.dot.digest = "x"; },
    v => { v.contributions.review.claude.content.reviews.push({ of: "claude", text: "r" }); },
    v => { v.decision.workstreams[1].delegate = "grok"; },
    v => { v.decision.decidedBy = "grok"; },
    v => { v.submitted = ["dot", "dot"]; },
    v => { v.decision = null; },
    v => { v.contributions.proposal.codex = entry("codex", { text: "t", evidence: "e", uncertainty: "u" }); },
    v => { v.agenda = "x".repeat(2001); },
  ];
  for (const change of variants) {
    const copy = structuredClone(view);
    change(copy);
    assert.equal(projectMeetingResult("meetingRead", copy), null, change.toString());
  }
  assert.ok(projectMeetingResult("meetingDecide", { decision, version: 11, replayed: true, authorityStatus: "current" }));
  assert.equal(projectMeetingResult("meetingDecide", { decision: { ...decision, pin: 1 }, version: 11, replayed: true, authorityStatus: "current" }), null);
});
