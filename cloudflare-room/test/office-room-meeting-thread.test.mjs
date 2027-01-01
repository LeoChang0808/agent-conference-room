// N7 draft: the shared meeting thread core (office-room-meeting-thread.mjs), offline. An in-memory transactional
// store stands in for the room transaction (rolled back when the work throws); seats are judged either by a small
// stand-in seat table or by the real P1 real-seat gate's inspect (revocation, expiry). Fictional data only.
import assert from "node:assert/strict";
import test from "node:test";
import { OfficeAuthError } from "../src/office-auth-fixture.mjs";
import { createRoomMeetingThreads, MEETING_LIMITS, MeetingError, readCurrentMeetingDecisionForDispatch, readMeetingThread } from "../src/office-room-meeting-thread.mjs";
import { driver } from "./contracts/mcp-events-integration-world.mjs";
import { ROOM as AUTHORITY_ROOM, setup } from "./contracts/room-seat-authority-cases.mjs";

const ROOM = { environment: "test", officeId: "office-test-n7", roomId: "room-test-n7" };
const REQUEST = "77777777-7777-4777-8777-777777777777";
const OTHER = "88888888-8888-4888-8888-888888888888";
const RW = ["office.task:read", "office.task:write"];

/** One store, one transaction at a time; a throw discards every write of that call. */
function world({ seats: table, pending = [REQUEST, OTHER], enabled = true, inspect, room = ROOM, now, authorityRequired = false, authority } = {}) {
  let data = new Map();
  let clock = 1_800_000_000_000;
  const seats = table ?? { "b-dot": { seat: "dot", scopes: RW }, "b-claude": { seat: "claude", scopes: RW },
    "b-grok": { seat: "grok", scopes: RW }, "b-reader": { seat: "grok", scopes: ["office.task:read"] } };
  const judge = inspect ?? (async bearer => {
    const seat = seats[bearer];
    if (!seat || seat.revoked || (seat.expiresAt !== undefined && !(clock < seat.expiresAt))) throw new OfficeAuthError("E_UNAUTHENTICATED", 401);
    return { seat: seat.seat, scopes: seat.scopes };
  });
  let queue = Promise.resolve();
  const runInRoom = work => {
    const attempt = queue.then(async () => {
      const copy = new Map([...data].map(([key, value]) => [key, structuredClone(value)]));
      const result = await work({ get: async key => structuredClone(copy.get(key)), put: async (key, value) => { copy.set(key, structuredClone(value)); },
        inspect: judge, requestOpen: async id => pending.includes(id), ...(authority ? { authority } : {}) });
      data = copy;
      return result;
    });
    queue = attempt.catch(() => {});
    return attempt;
  };
  const threads = createRoomMeetingThreads({ runInRoom, ...room, now: now ?? (() => clock), enabled, authorityRequired });
  return { threads, seats, data: () => data, tick: ms => { clock += ms; }, get clock() { return clock; } };
}
const code = promise => promise.then(() => "ok", error => error.code);
const proposal = seat => ({ text: `${seat}'s fictional proposal`, evidence: `${seat}'s fictional evidence`, uncertainty: `${seat}'s doubt` });
const review = seat => ({ reviews: ["dot", "claude", "grok"].filter(other => other !== seat).map(of => ({ of, text: `${seat} on ${of}` })) });
const revision = seat => ({ text: `${seat}'s revision`, unresolved: seat === "grok" ? ["Grok still prefers option B"] : [] });
const CONTENT = { proposal, review, revision };
const BEARER = { dot: "b-dot", claude: "b-claude", grok: "b-grok" };
async function discuss(w, phases = ["proposal", "review", "revision"]) {
  for (const phase of phases) for (const seat of ["claude", "grok", "dot"]) {
    await w.threads.contribute(BEARER[seat], { requestId: REQUEST, phase, content: CONTENT[phase](seat) });
  }
}
const ws = (id, owner, verifier, extra = {}) => ({ id, owner, title: `Fictional ${id}`, verifier,
  acceptance: [{ id: "c1", check: "A fictional check", evidence: "A fictional evidence" }], ...extra });
const DECISION = { requestId: REQUEST, summary: "Claude drafts, Grok reviews the data, Dot's Codex builds the fixture",
  evidence: [{ seat: "dot", phase: "proposal" }, { seat: "claude", phase: "revision" }, { seat: "grok", phase: "review" }],
  workstreams: [ws("ws-1", "claude", "grok"), ws("ws-2", "grok", "claude"), ws("ws-3", "dot", "claude", { delegate: "codex" })] };

test("off unless enabled; the room must be a real-seat Test room with bounded limits", async () => {
  const off = world({ enabled: false });
  assert.equal(await code(off.threads.open("b-dot", { requestId: REQUEST, agenda: "Plan" })), "E_FEATURE_DISABLED");
  assert.equal(off.data().size, 0);
  for (const options of [{ officeId: "office-syn-a" }, { roomId: "room-syn-a" }, { environment: "production" },
    { limits: { ...MEETING_LIMITS, text: MEETING_LIMITS.text + 1 } }, { runInRoom: undefined }]) {
    assert.throws(() => createRoomMeetingThreads({ runInRoom: () => {}, ...ROOM, now: Date.now, enabled: true, ...options }), TypeError);
  }
});

test("Dot chairs: only Dot opens, only for a pending request of this room; same agenda replays, another conflicts", async () => {
  const w = world();
  assert.equal(await code(w.threads.open("b-claude", { requestId: REQUEST, agenda: "Plan" })), "E_FORBIDDEN");
  assert.equal(await code(w.threads.open("b-dot", { requestId: "99999999-9999-4999-8999-999999999999", agenda: "Plan" })), "E_UNKNOWN_REQUEST");
  assert.equal(await code(w.threads.open("b-dot", { requestId: REQUEST, agenda: "Plan", seat: "claude" })), "E_INVALID_REQUEST");
  const opened = await w.threads.open("b-dot", { requestId: REQUEST, agenda: "Plan the fictional launch" });
  assert.deepEqual([opened.phase, opened.chair, opened.replayed, opened.version], ["proposal", "dot", false, 1]);
  assert.equal((await w.threads.open("b-dot", { requestId: REQUEST, agenda: "Plan the fictional launch" })).replayed, true);
  assert.equal(await code(w.threads.open("b-dot", { requestId: REQUEST, agenda: "Something else" })), "E_MEETING_EXISTS");
  assert.deepEqual(w.data().get("meeting-thread-index"), [REQUEST]);
  assert.equal(await code(w.threads.open("b-dot", { requestId: OTHER, agenda: "Bearer abcdefghijklmnopqrstuvwxyz" })), "E_CREDENTIAL_CONTENT");
  assert.equal(w.data().has("meeting-thread:" + OTHER), false);
});

test("each seat contributes once per phase under its own bearer; the phase waits for all three; no current-round peeking", async () => {
  const w = world();
  await w.threads.open("b-dot", { requestId: REQUEST, agenda: "Plan" });
  const first = await w.threads.contribute("b-claude", { requestId: REQUEST, phase: "proposal", content: proposal("claude") });
  assert.deepEqual([first.phase, first.replayed], ["proposal", false]);
  // Nobody sees Claude's proposal yet, not even Claude; only who has submitted.
  for (const bearer of ["b-claude", "b-dot", "b-reader"]) {
    const seen = await w.threads.read(bearer, { requestId: REQUEST });
    assert.deepEqual([seen.contributions, seen.submitted], [{}, ["claude"]], bearer);
  }
  // The same content replays; other content, a later phase, or a field naming another seat is refused.
  assert.equal((await w.threads.contribute("b-claude", { requestId: REQUEST, phase: "proposal", content: proposal("claude") })).replayed, true);
  assert.equal(await code(w.threads.contribute("b-claude", { requestId: REQUEST, phase: "proposal", content: proposal("grok") })), "E_ALREADY_SUBMITTED");
  assert.equal(await code(w.threads.contribute("b-grok", { requestId: REQUEST, phase: "review", content: review("grok") })), "E_WRONG_PHASE");
  assert.equal(await code(w.threads.contribute("b-dot", { requestId: REQUEST, phase: "proposal", content: { ...proposal("dot"), seat: "grok" } })),
    "E_INVALID_REQUEST");
  assert.equal(await code(w.threads.contribute("b-reader", { requestId: REQUEST, phase: "proposal", content: proposal("grok") })), "E_FORBIDDEN");
  await w.threads.contribute("b-grok", { requestId: REQUEST, phase: "proposal", content: proposal("grok") });
  assert.equal((await w.threads.read("b-grok", { requestId: REQUEST })).phase, "proposal", "two of three do not advance");
  const last = await w.threads.contribute("b-dot", { requestId: REQUEST, phase: "proposal", content: proposal("dot") });
  assert.equal(last.phase, "review");
  const after = await w.threads.read("b-claude", { requestId: REQUEST });
  assert.deepEqual(Object.keys(after.contributions.proposal).sort(), ["claude", "dot", "grok"]);
  assert.equal(after.contributions.proposal.grok.seat, "grok");
  assert.equal(after.contributions.proposal.grok.content.text, "grok's fictional proposal");
  assert.equal(after.contributions.review, undefined);
});

test("a review names exactly the two other seats; a revision keeps its unresolved disagreements", async () => {
  const w = world();
  await w.threads.open("b-dot", { requestId: REQUEST, agenda: "Plan" });
  await discuss(w, ["proposal"]);
  for (const reviews of [[{ of: "claude", text: "x" }], [{ of: "claude", text: "x" }, { of: "claude", text: "y" }],
    [{ of: "claude", text: "self" }, { of: "grok", text: "x" }], [{ of: "dot", text: "x" }, { of: "grok", text: "y" }, { of: "grok", text: "z" }]]) {
    assert.equal(await code(w.threads.contribute("b-claude", { requestId: REQUEST, phase: "review", content: { reviews } })), "E_INVALID_REQUEST");
  }
  await discuss(w, ["review"]);
  assert.equal(await code(w.threads.contribute("b-grok", { requestId: REQUEST, phase: "revision",
    content: { text: "ok", unresolved: Array(MEETING_LIMITS.unresolvedItems + 1).fill("x") } })), "E_INVALID_REQUEST");
  await discuss(w, ["revision"]);
  const seen = await w.threads.read("b-dot", { requestId: REQUEST });
  assert.equal(seen.phase, "awaiting_decision");
  assert.deepEqual(seen.contributions.revision.grok.content.unresolved, ["Grok still prefers option B"]);
});

test("Dot decides only after all three seats contributed to every phase, citing evidence of all three", async () => {
  const w = world();
  await w.threads.open("b-dot", { requestId: REQUEST, agenda: "Plan" });
  await discuss(w, ["proposal", "review"]);
  assert.equal(await code(w.threads.decide("b-dot", DECISION)), "E_WRONG_PHASE", "no decision before the revision round is complete");
  await discuss(w, ["revision"]);
  assert.equal(await code(w.threads.decide("b-claude", DECISION)), "E_FORBIDDEN", "only the chair decides");
  for (const evidence of [[{ seat: "dot", phase: "proposal" }, { seat: "claude", phase: "revision" }, { seat: "claude", phase: "review" }],
    [{ seat: "dot", phase: "proposal" }, { seat: "dot", phase: "review" }, { seat: "dot", phase: "revision" }]]) {
    assert.equal(await code(w.threads.decide("b-dot", { ...DECISION, evidence })), "E_EVIDENCE", JSON.stringify(evidence));
  }
  assert.equal(await code(w.threads.decide("b-dot", { ...DECISION, evidence: [...DECISION.evidence, DECISION.evidence[0]] })), "E_INVALID_REQUEST");
  const decided = await w.threads.decide("b-dot", DECISION);
  assert.equal(decided.replayed, false);
  assert.equal(decided.decision.decidedBy, "dot");
  assert.deepEqual(decided.decision.unresolved, [{ seat: "dot", items: [] }, { seat: "claude", items: [] },
    { seat: "grok", items: ["Grok still prefers option B"] }], "every seat's disagreements stay with the decision");
  assert.deepEqual(decided.decision.workstreams.map(item => [item.owner, item.verifier, item.delegate ?? null]),
    [["claude", "grok", null], ["grok", "claude", null], ["dot", "claude", "codex"]]);
  assert.equal((await w.threads.decide("b-dot", DECISION)).replayed, true);
  assert.equal(await code(w.threads.decide("b-dot", { ...DECISION, summary: "Changed" })), "E_DECISION_CONFLICT");
  assert.equal(await code(w.threads.contribute("b-claude", { requestId: REQUEST, phase: "revision", content: { text: "late", unresolved: [] } })),
    "E_ALREADY_SUBMITTED");
  const seen = await w.threads.read("b-grok", { requestId: REQUEST });
  assert.deepEqual([seen.phase, seen.decision.summary], ["decided", DECISION.summary]);
});

test("Dot is not an unrestricted assignee and never verifies Codex; every workstream has an independent verifier", async () => {
  const w = world();
  await w.threads.open("b-dot", { requestId: REQUEST, agenda: "Plan" });
  await discuss(w);
  for (const [name, workstreams] of [
    ["only Dot", [ws("ws-1", "dot", "claude", { delegate: "codex" })]],
    ["two Dot workstreams", [ws("ws-1", "claude", "grok"), ws("ws-2", "dot", "claude", { delegate: "codex" }), ws("ws-3", "dot", "grok", { delegate: "codex" })]],
    ["Dot without Codex", [ws("ws-1", "claude", "grok"), ws("ws-2", "dot", "claude")]],
    ["Codex under a lead", [ws("ws-1", "claude", "grok", { delegate: "codex" })]],
    ["self-verified", [ws("ws-1", "claude", "claude")]],
    ["Dot verifies Codex", [ws("ws-1", "claude", "grok"), ws("ws-2", "dot", "dot", { delegate: "codex" })]],
  ]) assert.equal(await code(w.threads.decide("b-dot", { ...DECISION, workstreams })), "E_PLAN", name);
  for (const workstreams of [[], [ws("ws-1", "claude", "grok"), ws("ws-1", "grok", "claude")], [ws("ws-1", "claude", "grok", { delegate: "human" })],
    [ws("ws-1", "codex", "grok")], [{ ...ws("ws-1", "claude", "grok"), acceptance: [] }]]) {
    assert.equal(await code(w.threads.decide("b-dot", { ...DECISION, workstreams })), "E_INVALID_REQUEST", JSON.stringify(workstreams));
  }
  assert.equal((await w.threads.read("b-dot", { requestId: REQUEST })).phase, "awaiting_decision", "nothing was decided");
});

test("a revoked or expired seat, or credential material, writes nothing", async () => {
  const w = world();
  await w.threads.open("b-dot", { requestId: REQUEST, agenda: "Plan" });
  const before = structuredClone([...w.data()]);
  w.seats["b-claude"].revoked = true;
  assert.equal(await code(w.threads.contribute("b-claude", { requestId: REQUEST, phase: "proposal", content: proposal("claude") })), "E_UNAUTHENTICATED");
  w.seats["b-grok"].expiresAt = w.clock + 1000;
  w.tick(1000);
  assert.equal(await code(w.threads.contribute("b-grok", { requestId: REQUEST, phase: "proposal", content: proposal("grok") })), "E_UNAUTHENTICATED");
  assert.equal(await code(w.threads.read("b-grok", { requestId: REQUEST })), "E_UNAUTHENTICATED");
  assert.equal(await code(w.threads.contribute("b-dot", { requestId: REQUEST, phase: "proposal",
    content: { ...proposal("dot"), evidence: "aot_" + "A".repeat(43) } })), "E_CREDENTIAL_CONTENT");
  assert.deepEqual([...w.data()], before);
});

test("a damaged stored thread fails closed", async () => {
  const w = world();
  await w.threads.open("b-dot", { requestId: REQUEST, agenda: "Plan" });
  await discuss(w, ["proposal"]);
  const stored = w.data().get("meeting-thread:" + REQUEST);
  for (const damage of [t => { t.phase = "revision"; }, t => { delete t.contributions.proposal.grok; }, t => { t.chair = "claude"; },
    t => { t.contributions.review.dot = { seat: "claude", at: 1, content: {} }; }, t => { t.roomId = "room-test-other"; }, t => { t.decision = {}; }]) {
    const copy = structuredClone(stored);
    damage(copy);
    assert.throws(() => readMeetingThread(copy, ROOM), error => error instanceof MeetingError && error.code === "E_UNEXPECTED_STATE");
  }
  w.data().set("meeting-thread:" + REQUEST, { ...stored, version: 0 });
  assert.equal(await code(w.threads.read("b-dot", { requestId: REQUEST })), "E_UNEXPECTED_STATE");
});

test("the room holds at most maxThreads threads", async () => {
  const ids = Array.from({ length: MEETING_LIMITS.maxThreads + 1 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
  const w = world({ pending: ids });
  for (const id of ids.slice(0, -1)) await w.threads.open("b-dot", { requestId: id, agenda: "Plan" });
  assert.equal(await code(w.threads.open("b-dot", { requestId: ids.at(-1), agenda: "Plan" })), "E_MEETING_LIMIT");
});

test("with the real P1 real-seat gate: authentic seats, revocation and expiry decided by the gate", async () => {
  const room = await setup(driver);
  try {
    await room.operator.init();
    const bearer = {};
    for (const seat of ["dot", "claude", "grok"]) bearer[seat] = (await room.operator.issue({ seat, ttlMs: 3600000 })).bearer;
    // The stand-in transaction judges each call with the gate's own inspect (in the runtime: the same room transaction).
    const w = world({ inspect: value => room.gate.inspect(value), room: AUTHORITY_ROOM, now: () => room.clock.value });
    const threads = w.threads;
    await threads.open(bearer.dot, { requestId: REQUEST, agenda: "Plan with real seats" });
    assert.equal(await code(threads.open(bearer.claude, { requestId: OTHER, agenda: "Plan" })), "E_FORBIDDEN");
    await threads.contribute(bearer.claude, { requestId: REQUEST, phase: "proposal", content: proposal("claude") });
    await room.operator.revoke({ seat: "grok" });
    assert.equal(await code(threads.contribute(bearer.grok, { requestId: REQUEST, phase: "proposal", content: proposal("grok") })), "E_UNAUTHENTICATED");
    room.clock.value += 3600000;
    assert.equal(await code(threads.read(bearer.dot, { requestId: REQUEST })), "E_UNAUTHENTICATED");
    assert.deepEqual(w.data().get("meeting-thread:" + REQUEST).contributions.proposal.claude.seat, "claude");
  } finally {
    await room.cleanup();
  }
});

test("a persisted decision and log cannot be forged or copied under a different request", async () => {
  const w = world();
  await w.threads.open("b-dot", { requestId: REQUEST, agenda: "Plan" });
  await discuss(w);
  await w.threads.decide("b-dot", DECISION);
  const stored = w.data().get("meeting-thread:" + REQUEST);
  for (const damage of [t => { t.requestId = OTHER; }, t => { t.decision.decidedBy = "grok"; },
    t => { t.decision.workstreams[0].verifier = t.decision.workstreams[0].owner; },
    t => { t.decision.unresolved.pop(); }, t => { t.log[1].seat = "dot"; },
    t => { t.log[2].phase = "decided"; }, t => { t.version += 1; },
    t => { t.contributions.proposal.claude.content.evidence = "Bearer " + "a".repeat(24); },
    t => { t.contributions.review.dot.content.reviews[0].of = "dot"; }]) {
    const copy = structuredClone(stored);
    damage(copy);
    assert.throws(() => readMeetingThread(copy, ROOM, REQUEST), { code: "E_UNEXPECTED_STATE" });
  }
});

test("strict core defaults to current non-secret authority and refuses missing projection", async () => {
  const missing = world({ authorityRequired: true });
  assert.equal(await code(missing.threads.open("b-dot", { requestId: REQUEST, agenda: "Plan" })), "E_MEETING_AUTHORITY_UNBOUND");
  assert.equal(missing.data().size, 0);
  let snapshot = { generation: 4, epochs: { dot: 1, claude: 1, grok: 1 } };
  const w = world({ authorityRequired: true, authority: async () => structuredClone(snapshot) });
  assert.equal((await w.threads.open("b-dot", { requestId: REQUEST, agenda: "Plan" })).authorityStatus, "current");
  await discuss(w);
  snapshot = { generation: 5, epochs: { dot: 1, claude: 1, grok: 2 } };
  assert.equal(await code(w.threads.decide("b-dot", DECISION)), "E_MEETING_AUTHORITY_STALE");
  assert.equal((await w.threads.read("b-dot", { requestId: REQUEST })).authorityStatus, "stale");
  const history = await w.threads.contribute("b-grok", { requestId: REQUEST, phase: "proposal", content: proposal("grok") });
  assert.deepEqual([history.replayed, history.authorityStatus], [true, "stale"]);
  assert.equal((await w.threads.read("b-dot", { requestId: REQUEST })).decision, null);
});

test("v2 allows several independently verified Dot coordination/delegated workstreams, not a fourth seat", async () => {
  const snapshot = { generation: 4, epochs: { dot: 1, claude: 1, grok: 1 } };
  const w = world({ authorityRequired: true, authority: async () => structuredClone(snapshot) });
  await w.threads.open("b-dot", { requestId: REQUEST, agenda: "Plan" });
  await discuss(w);
  const workstreams = [ws("lead", "claude", "grok"), ws("plan", "dot", "claude"), ws("coordinate", "dot", "grok"),
    ws("implementation-a", "dot", "grok", { delegate: "codex" }), ws("implementation-b", "dot", "claude", { delegate: "codex" }),
    ws("review", "grok", "dot")];
  for (const invalidWorkstreams of [
    [ws("self", "dot", "dot"), workstreams[0]],
    [ws("self-codex", "dot", "dot", { delegate: "codex" }), workstreams[0]],
    [ws("lead-codex", "grok", "claude", { delegate: "codex" })],
    [ws("only-dot", "dot", "grok")],
  ]) assert.equal(await code(w.threads.decide("b-dot", { ...DECISION, workstreams: invalidWorkstreams })), "E_PLAN");
  for (const invalidWorkstreams of [
    [...workstreams, ws("too-many", "dot", "grok")],
    [workstreams[0], ws("not-a-seat", "codex", "claude")],
    [workstreams[0], ws("not-a-verifier", "dot", "codex")],
    [workstreams[0], ws("unknown-delegate", "dot", "grok", { delegate: "other" })],
    [workstreams[0], ws("lead", "dot", "grok")],
  ]) assert.equal(await code(w.threads.decide("b-dot", { ...DECISION, workstreams: invalidWorkstreams })), "E_INVALID_REQUEST");
  assert.equal(await code(w.threads.decide("b-dot", { ...DECISION, workstreams })), "E_MEETING_PLAN_LIMIT");
  const correction = [workstreams[0], workstreams[1], workstreams[3]];
  const decision = { ...DECISION, workstreams: correction };
  assert.deepEqual((await w.threads.decide("b-dot", decision)).decision.workstreams, correction);
  assert.equal((await w.threads.decide("b-dot", decision)).replayed, true);
  // Simulate a historical 6-workstream v2 row written before the admission guard.
  const stored = w.data().get("meeting-thread:" + REQUEST);
  stored.decision.workstreams = workstreams.map(({id,owner,title,acceptance,verifier,delegate})=>({id,owner,title,acceptance,verifier,...(delegate ? {delegate} : {})}));
  assert.equal(readMeetingThread(stored, ROOM, REQUEST), stored);
  assert.equal((await w.threads.decide("b-dot", { ...DECISION, workstreams })).replayed, true);
  const falseV1 = structuredClone(stored);
  falseV1.schema = "ai-office.meeting-thread.v1";
  delete falseV1.authority;
  assert.throws(() => readMeetingThread(falseV1, ROOM, REQUEST), { code: "E_UNEXPECTED_STATE" },
    "historical v1 does not retroactively acquire new plan rules");
});

test("internal dispatch proof is request- and room-bound, Dot-only, decided v2, fresh/rechecked, and reads only", async () => {
  let snapshot = { generation: 4, epochs: { dot: 1, claude: 1, grok: 1 } };
  const w = world({ authorityRequired: true, authority: async () => structuredClone(snapshot) });
  const storedKey = "meeting-thread:" + REQUEST;
  const tx = { get: async key => structuredClone(w.data().get(key)),
    inspect: async bearer => ({ seat: w.seats[bearer]?.seat, scopes: w.seats[bearer]?.scopes }),
    authority: async () => structuredClone(snapshot) };
  const call = options => readCurrentMeetingDecisionForDispatch({ scope: ROOM, requestId: REQUEST, bearer: "b-dot", tx, ...options });
  assert.equal(await code(call()), "E_UNKNOWN_MEETING");
  await w.threads.open("b-dot", { requestId: REQUEST, agenda: "Plan" });
  assert.equal(await code(call()), "E_WRONG_PHASE");
  assert.equal(await code(call({ bearer: "b-claude" })), "E_FORBIDDEN");
  await discuss(w);
  await w.threads.decide("b-dot", DECISION);
  const before = structuredClone(w.data().get(storedKey));
  const result = await call();
  assert.deepEqual(Object.keys(result), ["requestId", "version", "decision"]);
  assert.equal(Object.hasOwn(result, "authority"), false);
  assert.equal(result.requestId, REQUEST);
  assert.deepEqual(result.decision.workstreams, DECISION.workstreams);
  assert.deepEqual(await call({ expected: result }), result);
  assert.equal(await code(call({ expected: { ...result, version: result.version + 1 } })), "E_DECISION_CONFLICT");
  assert.equal(await code(call({ requestId: OTHER })), "E_UNKNOWN_MEETING");
  assert.equal(await code(call({ scope: { ...ROOM, roomId: "room-test-other" } })), "E_UNEXPECTED_STATE");
  const wrongId = { ...before, requestId: OTHER };
  assert.equal(await code(call({ tx: { ...tx, get: async () => wrongId } })), "E_UNEXPECTED_STATE");
  snapshot = { generation: 5, epochs: { dot: 1, claude: 1, grok: 2 } };
  assert.equal(await code(call({ expected: result })), "E_MEETING_AUTHORITY_STALE");
  assert.deepEqual(w.data().get(storedKey), before, "proof never writes");
  const v1 = world();
  await v1.threads.open("b-dot", { requestId: REQUEST, agenda: "Plan" });
  await discuss(v1);
  await v1.threads.decide("b-dot", DECISION);
  const historical = v1.data().get(storedKey);
  assert.equal(readMeetingThread(historical, ROOM, REQUEST), historical);
  assert.equal(await code(call({ tx: { ...tx, get: async () => historical } })), "E_MEETING_AUTHORITY_UNBOUND");
});
